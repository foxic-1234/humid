import type { ScanNodeConfig } from "../config";
import type { DatabaseAdapter } from "../db/types";
import { logger } from "../logger/sanitizedLogger";
import type { KmsProvider } from "./kms";
import { encryptScanPriv } from "./kms";
import {
	getMinBirthdayHeight,
	validateLabelIndices,
	validateRegistrationPayload,
} from "./validation";

export interface AccountRouteContext {
	db: DatabaseAdapter;
	kms: KmsProvider;
	onAccountChanged?: (accountId: string) => void;
	config?: Partial<ScanNodeConfig>;
}

/**
 * Handle PUT /v1/accounts/{account_id}
 * Idempotent registration with envelope encryption and key verification.
 */
export async function handleRegisterAccount(
	accountId: string,
	body: unknown,
	_rawBodyStr: string,
	_headers: { timestamp?: string; nonce?: string; sig?: string },
	ctx: AccountRouteContext,
): Promise<{ status: number; body: any }> {
	const currentTip = ctx.db.getTipBlock()?.height;

	let validatedData;
	try {
		validatedData = validateRegistrationPayload(
			accountId,
			body,
			currentTip,
			ctx.config?.startHeight ?? 0,
		);
	} catch (err: any) {
		return {
			status: 400,
			body: {
				error: {
					code: err.message.includes("account_id mismatch")
						? "INVALID_ACCOUNT_ID"
						: "INVALID_PAYLOAD",
					message: err.message,
					details: null,
				},
			},
		};
	}

	// Envelope encrypt scanPriv with accountId as AAD
	const { scanPrivEnc, dekId, wrappedDek } = await encryptScanPriv(
		validatedData.scanPrivHex,
		ctx.kms,
		validatedData.accountId,
	);

	// Pack wrappedDek into dekId field (or store alongside)
	// We format dekId as "id|wrappedDek" for full recovery
	const compositeDekId = `${dekId}|${wrappedDek}`;

	const nowIso = new Date().toISOString();
	const existing = ctx.db.getAccount(validatedData.accountId);

	const isNew = existing === null;
	const birthday = validatedData.birthdayHeight;
	// Only an explicitly earlier birthday re-opens backfill; re-registration is otherwise a no-op.
	const backfill = isNew
		? birthday
		: birthday < existing.birthdayHeight
			? Math.min(existing.backfillHeight, birthday)
			: existing.backfillHeight;
	const effectiveBirthday = isNew ? birthday : Math.min(existing.birthdayHeight, birthday);

	ctx.db.upsertAccount({
		accountId: validatedData.accountId,
		network: validatedData.network,
		scanPubkey: validatedData.scanPubkeyHex,
		scanPrivEnc,
		dekId: compositeDekId,
		spendPubkey: validatedData.spendPubkeyHex,
		labelIndices: validatedData.labelIndices,
		birthdayHeight: effectiveBirthday,
		backfillHeight: backfill,
		lastSeenAt: nowIso,
		createdAt: existing ? existing.createdAt : nowIso,
	});

	ctx.onAccountChanged?.(validatedData.accountId);
	logger.info(`Account registered: ${validatedData.accountId} (isNew: ${isNew})`);

	return {
		status: isNew ? 201 : 200,
		body: {
			accountId: validatedData.accountId,
			network: validatedData.network,
			state: currentTip !== undefined && backfill < currentTip ? "backfilling" : "live",
			birthdayHeight: effectiveBirthday,
			liveHeight: currentTip ?? 0,
			backfillHeight: backfill,
			createdAt: existing ? existing.createdAt : nowIso,
		},
	};
}

/**
 * Handle PATCH /v1/accounts/{account_id}
 * Update label indices or shift birthday height backwards for rescan.
 */
export async function handleUpdateAccount(
	accountId: string,
	body: unknown,
	ctx: AccountRouteContext,
): Promise<{ status: number; body: any }> {
	const account = ctx.db.getAccount(accountId);
	if (!account) {
		return {
			status: 404,
			body: {
				error: {
					code: "ACCOUNT_NOT_FOUND",
					message: `Account ${accountId} is not registered`,
					details: null,
				},
			},
		};
	}

	if (!body || typeof body !== "object") {
		return {
			status: 400,
			body: {
				error: {
					code: "INVALID_PAYLOAD",
					message: "Expected JSON object for update",
					details: null,
				},
			},
		};
	}

	const payload = body as { labelIndices?: unknown; birthdayHeight?: unknown };
	const currentTip = ctx.db.getTipBlock()?.height;

	let newBirthday = account.birthdayHeight;
	let newBackfill = account.backfillHeight;

	if (payload.birthdayHeight !== undefined) {
		if (
			typeof payload.birthdayHeight !== "number" ||
			!Number.isInteger(payload.birthdayHeight) ||
			payload.birthdayHeight < 0
		) {
			return {
				status: 400,
				body: {
					error: {
						code: "INVALID_BIRTHDAY",
						message: "birthdayHeight must be a non-negative integer",
						details: null,
					},
				},
			};
		}

		const minBirthday = getMinBirthdayHeight(
			account.network,
			ctx.config?.startHeight ?? 0,
			currentTip,
		);
		if (payload.birthdayHeight < minBirthday) {
			return {
				status: 400,
				body: {
					error: {
						code: "INVALID_BIRTHDAY",
						message: `birthdayHeight below indexed range (min ${minBirthday})`,
						details: null,
					},
				},
			};
		}

		if (currentTip !== undefined && payload.birthdayHeight > currentTip) {
			return {
				status: 400,
				body: {
					error: {
						code: "INVALID_BIRTHDAY",
						message: "birthdayHeight cannot be ahead of current chain tip",
						details: null,
					},
				},
			};
		}

		newBirthday = payload.birthdayHeight;
		// If birthday decreased, trigger backfill
		if (newBirthday < newBackfill) {
			newBackfill = newBirthday;
		}
	}

	let newLabels = account.labelIndices;
	if (payload.labelIndices !== undefined) {
		try {
			newLabels = validateLabelIndices(payload.labelIndices);
		} catch (err: any) {
			return {
				status: 400,
				body: {
					error: {
						code: "INVALID_PAYLOAD",
						message: err.message,
						details: null,
					},
				},
			};
		}
	}

	const nowIso = new Date().toISOString();
	ctx.db.updateAccount(accountId, {
		labelIndices: newLabels,
		birthdayHeight: newBirthday,
		backfillHeight: newBackfill,
		lastSeenAt: nowIso,
	});
	ctx.onAccountChanged?.(accountId);

	const state = currentTip !== undefined && newBackfill < currentTip ? "backfilling" : "live";

	return {
		status: 200,
		body: {
			accountId,
			state,
			labelIndices: newLabels,
			birthdayHeight: newBirthday,
			backfillHeight: newBackfill,
			liveHeight: currentTip ?? 0,
		},
	};
}

/**
 * Handle DELETE /v1/accounts/{account_id}
 * Complete revocation: purges account, key material, outputs, events.
 */
export async function handleDeleteAccount(
	accountId: string,
	ctx: AccountRouteContext,
): Promise<{ status: number; body: any }> {
	const deleted = ctx.db.deleteAccount(accountId);
	if (!deleted) {
		return {
			status: 404,
			body: {
				error: {
					code: "ACCOUNT_NOT_FOUND",
					message: `Account ${accountId} not found`,
					details: null,
				},
			},
		};
	}

	ctx.onAccountChanged?.(accountId);
	logger.info(`Account purged and deleted: ${accountId}`);

	return {
		status: 200,
		body: {
			accountId,
			deleted: true,
		},
	};
}

/**
 * Handle GET /v1/accounts/{account_id}/status
 */
export async function handleGetAccountStatus(
	accountId: string,
	ctx: AccountRouteContext,
): Promise<{ status: number; body: any }> {
	const account = ctx.db.getAccount(accountId);
	if (!account) {
		return {
			status: 404,
			body: {
				error: {
					code: "ACCOUNT_NOT_FOUND",
					message: `Account ${accountId} not found`,
					details: null,
				},
			},
		};
	}

	const currentTip = ctx.db.getTipBlock()?.height;
	const state =
		currentTip !== undefined && account.backfillHeight < currentTip ? "backfilling" : "live";
	const events = ctx.db.getEventsSince(accountId, 0, 1000);

	return {
		status: 200,
		body: {
			accountId,
			state,
			tipHeight: currentTip ?? 0,
			liveHeight: currentTip ?? 0,
			backfillHeight: account.backfillHeight,
			birthdayHeight: account.birthdayHeight,
			labelIndices: account.labelIndices,
			totalEvents: events.length,
		},
	};
}
