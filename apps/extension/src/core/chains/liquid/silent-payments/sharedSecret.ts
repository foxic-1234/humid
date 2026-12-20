import { computeTxInputs, recipientSharedSecretScalar, type SpTransaction } from "@humid/sp-core";

import { loadLwkWasm } from "../adapters/lwk/loadLwkWasm";

const POINT_LEN = 33;

/**
 * Multiply each point by `scalars`' scalar (one for all, or one per point) in LWK's libsecp256k1,
 * many times faster than JavaScript: the curve step of scanning, once per candidate transaction.
 * LWK overwrites the scalars it is given, so it gets a copy.
 */
async function multiply(points: Uint8Array[], scalars: Uint8Array): Promise<Uint8Array[]> {
	if (points.length === 0) return [];
	const lwk = await loadLwkWasm();
	const joined = new Uint8Array(points.length * POINT_LEN);
	points.forEach((p, i) => {
		if (p.length !== POINT_LEN) throw new Error("Expected a 33-byte compressed point");
		joined.set(p, i * POINT_LEN);
	});
	const copy = scalars.slice();
	try {
		const out = lwk.silentPaymentSharedSecrets(joined, copy);
		return points.map((_, i) => out.slice(i * POINT_LEN, (i + 1) * POINT_LEN));
	} finally {
		copy.fill(0);
	}
}

/** The shared secrets `S = b_scan · tweak` for a tweak server's tweaks, in one call. */
export function sharedSecretsFromTweaks(
	scanPrivateKey: Uint8Array,
	tweaks: Uint8Array[],
): Promise<Uint8Array[]> {
	return multiply(tweaks, scanPrivateKey);
}

/**
 * The shared secret `S = (input_hash · b_scan) · A` from a transaction's own inputs, whose
 * prevouts must be known; null if the transaction cannot pay a Silent Payment.
 */
export async function sharedSecretFromInputs(
	scanPrivateKey: Uint8Array,
	tx: SpTransaction,
): Promise<Uint8Array | null> {
	const inputs = computeTxInputs(tx);
	if (!inputs) return null;
	const scalar = recipientSharedSecretScalar(scanPrivateKey, inputs.inputHash);
	try {
		const [S] = await multiply([inputs.A], scalar);
		return S ?? null;
	} finally {
		scalar.fill(0);
	}
}
