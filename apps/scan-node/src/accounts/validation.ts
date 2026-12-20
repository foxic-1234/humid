import { computeAccountId, ELIP352_FIRST_BLOCK } from "@humid/sp-core";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

export const CURVE_ORDER = secp256k1.CURVE.n;

export const MAX_LABELS = 100;

/**
 * Lowest birthday the node accepts per network: the scanning floor (`ELIP352_FIRST_BLOCK`), bounding
 * how far back one account can make the node backfill. Payments below it are never found
 * (docs/scan-node-protocol.md, PUT /v1/accounts).
 */
export const ELIP352_ACTIVATION: Record<string, number> = {
	"liquid-mainnet": ELIP352_FIRST_BLOCK.mainnet,
	"liquid-testnet": ELIP352_FIRST_BLOCK.testnet,
	"liquid-regtest": ELIP352_FIRST_BLOCK.regtest,
};

export function validateLabelIndices(raw: unknown): number[] {
	if (!Array.isArray(raw) || raw.length > MAX_LABELS) {
		throw new Error(`labelIndices must be an array of at most ${MAX_LABELS} integers`);
	}
	for (const idx of raw) {
		if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx > 0x7fffffff) {
			throw new Error("Each labelIndex must be an integer in [0, 2^31-1]");
		}
	}
	return Array.from(new Set(raw as number[])).toSorted((a, b) => a - b);
}

export function getMinBirthdayHeight(
	network: string,
	startHeight = 0,
	currentTipHeight?: number,
): number {
	const activation = ELIP352_ACTIVATION[network] ?? 0;
	const tip = currentTipHeight ?? 0;
	// If chain tip is below activation height (e.g. regtest or mock chain in test environment),
	// allow starting from startHeight.
	const effectiveActivation = tip < activation ? 0 : activation;
	return Math.max(startHeight, effectiveActivation);
}

export interface RegisterAccountPayload {
	network: string;
	scanPriv: string;
	spendPub: string;
	labelIndices?: number[];
	birthdayHeight?: number;
}

export interface ValidatedAccountData {
	network: string;
	scanPrivHex: string;
	scanPubkeyHex: string;
	accountId: string;
	spendPubkeyHex: string;
	labelIndices: number[];
	birthdayHeight: number;
}

/**
 * Validate registration payload according to ELIP-352 scan node protocol.
 */
export function validateRegistrationPayload(
	accountIdFromPath: string,
	body: unknown,
	currentTipHeight?: number,
	startHeight = 0,
): ValidatedAccountData {
	if (!body || typeof body !== "object") {
		throw new Error("Invalid request body: expected JSON object");
	}

	const payload = body as Partial<RegisterAccountPayload>;

	// 1. Validate Network
	if (!payload.network || typeof payload.network !== "string") {
		throw new Error("Missing or invalid 'network' field");
	}
	const network = payload.network.toLowerCase();
	if (!["liquid-mainnet", "liquid-testnet", "liquid-regtest"].includes(network)) {
		throw new Error(`Unsupported network: ${network}`);
	}

	// 2. Validate scanPriv scalar
	if (!payload.scanPriv || typeof payload.scanPriv !== "string" || payload.scanPriv.length !== 64) {
		throw new Error("scanPriv must be a 64-character hex string");
	}
	let scanPrivScalar: bigint;
	try {
		scanPrivScalar = BigInt(`0x${payload.scanPriv}`);
	} catch {
		throw new Error("scanPriv is not a valid hex integer");
	}
	if (scanPrivScalar <= 0n || scanPrivScalar >= CURVE_ORDER) {
		throw new Error("scanPriv scalar out of range [1, q-1]");
	}

	// 3. Derive scan_pubkey and verify account_id
	const scanPrivBytes = hexToBytes(payload.scanPriv);
	const scanPubPoint = secp256k1.Point.fromPrivateKey(scanPrivBytes);
	const scanPubkeyHex = bytesToHex(scanPubPoint.toRawBytes(true)); // 33-byte compressed

	const expectedAccountId = computeAccountId(network, scanPubPoint.toRawBytes(true));
	if (accountIdFromPath.toLowerCase() !== expectedAccountId.toLowerCase()) {
		throw new Error(
			`account_id mismatch: path has ${accountIdFromPath}, but derived is ${expectedAccountId}`,
		);
	}

	// 4. Validate spendPub point
	if (!payload.spendPub || typeof payload.spendPub !== "string" || payload.spendPub.length !== 66) {
		throw new Error("spendPub must be a 66-character compressed hex public key");
	}
	try {
		const spendPt = secp256k1.Point.fromHex(payload.spendPub);
		spendPt.assertValidity();
	} catch {
		throw new Error("spendPub is not a valid secp256k1 point");
	}

	// 5. Validate labelIndices
	const labelIndices = validateLabelIndices(payload.labelIndices ?? []);

	// 6. Validate birthdayHeight
	const minBirthday = getMinBirthdayHeight(network, startHeight, currentTipHeight);
	let birthdayHeight = payload.birthdayHeight;
	if (birthdayHeight !== undefined) {
		if (
			typeof birthdayHeight !== "number" ||
			!Number.isInteger(birthdayHeight) ||
			birthdayHeight < 0
		) {
			throw new Error("birthdayHeight must be an integer >= 0");
		}
		if (birthdayHeight < minBirthday) {
			throw new Error(`birthdayHeight below indexed range (min ${minBirthday})`);
		}
		if (currentTipHeight !== undefined && birthdayHeight > currentTipHeight) {
			throw new Error(
				`birthdayHeight (${birthdayHeight}) cannot be ahead of chain tip (${currentTipHeight})`,
			);
		}
	} else {
		birthdayHeight =
			currentTipHeight !== undefined ? Math.max(currentTipHeight, minBirthday) : minBirthday;
	}

	return {
		network,
		scanPrivHex: payload.scanPriv.toLowerCase(),
		scanPubkeyHex: scanPubkeyHex.toLowerCase(),
		accountId: expectedAccountId.toLowerCase(),
		spendPubkeyHex: payload.spendPub.toLowerCase(),
		labelIndices,
		birthdayHeight,
	};
}
