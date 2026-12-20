import type { DatabaseAdapter } from "../db/types";
import { type KmsProvider, zeroize } from "./kms";

export interface MasterKeyRotation {
	/** Accounts whose data key is now wrapped with the new master key. */
	rewrapped: number;
	/** Accounts already wrapped with the new master key (an interrupted rotation run again). */
	alreadyNew: number;
	/** Accounts deleted or registered again while the rotation ran; they are left as they are. */
	changedMeanwhile: number;
}

function splitDekId(compositeDekId: string): { dekId: string; wrappedDek: string } {
	const at = compositeDekId.indexOf("|");
	if (at === -1) throw new Error("Invalid compositeDekId format: expected 'dekId|wrappedDek'");
	return { dekId: compositeDekId.slice(0, at), wrappedDek: compositeDekId.slice(at + 1) };
}

async function tryUnwrap(kms: KmsProvider, compositeDekId: string): Promise<Uint8Array | null> {
	const { dekId, wrappedDek } = splitDekId(compositeDekId);
	try {
		return await kms.unwrapKey(wrappedDek, dekId);
	} catch {
		return null;
	}
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
	return diff === 0;
}

/**
 * Wrap every account's data key with a new master key. Only the data keys are unwrapped: the
 * encrypted scan keys stay as they are and are never decrypted. Nothing is written unless every
 * account opens with one of the two keys, and all accounts change in one transaction. Run it with
 * the node stopped: an account the node registers meanwhile keeps the old key.
 */
export async function rotateMasterKey(
	db: DatabaseAdapter,
	current: KmsProvider,
	next: KmsProvider,
): Promise<MasterKeyRotation> {
	const updates: Array<{ accountId: string; from: string; to: string }> = [];
	let alreadyNew = 0;
	let unreadable = 0;
	for (const account of db.getAllAccounts()) {
		const dek = await tryUnwrap(current, account.dekId);
		if (!dek) {
			const opened = await tryUnwrap(next, account.dekId);
			if (opened) {
				zeroize(opened);
				alreadyNew++;
			} else unreadable++;
			continue;
		}
		try {
			const { encryptedDek, dekId } = await next.wrapKey(dek);
			const to = `${dekId}|${encryptedDek}`;
			const check = await tryUnwrap(next, to);
			const ok = check !== null && sameBytes(check, dek);
			if (check) zeroize(check);
			if (!ok) throw new Error("A data key wrapped with the new master key does not open again");
			updates.push({ accountId: account.accountId, from: account.dekId, to });
		} finally {
			zeroize(dek);
		}
	}
	if (unreadable > 0) {
		throw new Error(
			`${unreadable} account(s) open with neither master key; nothing was changed. Is the current key right?`,
		);
	}
	const rewrapped = updates.length === 0 ? 0 : db.replaceAccountDekIds(updates);
	return { rewrapped, alreadyNew, changedMeanwhile: updates.length - rewrapped };
}
