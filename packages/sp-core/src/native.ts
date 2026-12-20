/**
 * The curve step of tweak computation and scanning in the system's libsecp256k1, through Bun's FFI,
 * for the servers: the same results as `computeTxTweak` and `matchTxForRecipient`, many times
 * faster than JavaScript. Without the library the JavaScript versions run. Bun only: the
 * extension never imports this module.
 */
import { dlopen, FFIType } from "bun:ffi";

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { numberToBytesBE } from "@noble/curves/utils.js";

import { K_MAX, precomputeLabelPoints, toScalarBigInt } from "./crypto";
import {
	computeTxInputs,
	computeTxTweak as computeTxTweakJs,
	matchTxForRecipient as matchTxForRecipientJs,
	matchTxWithSharedSecret,
} from "./tx";
import type { SpRecipientMatch, SpTransaction, TxTweakResult } from "./types";

/** `SECP256K1_CONTEXT_VERIFY`: accepted by every release, `SECP256K1_CONTEXT_NONE` since 0.2. */
const CONTEXT_FLAGS = 0x101;
/** `SECP256K1_EC_COMPRESSED`. */
const EC_COMPRESSED = 0x102;
/** Size of the library's opaque `secp256k1_pubkey`. */
const PUBKEY_STRUCT_LEN = 64;

/** Library names tried in order after `SECP256K1_LIB`. */
const LIBRARY_NAMES = [
	"libsecp256k1.so.2",
	"libsecp256k1.so.1",
	"libsecp256k1.so",
	"libsecp256k1.dylib",
	"libsecp256k1.2.dylib",
];

export type PointMultiplier = (point: Uint8Array, scalar: Uint8Array) => Uint8Array;

type Native = { multiply: PointMultiplier; library: string };

let loaded: Native | null | undefined;

function loadNative(): Native | null {
	if (loaded !== undefined) return loaded;
	loaded = null;
	const fromEnv = process.env.SECP256K1_LIB;
	for (const name of fromEnv ? [fromEnv] : LIBRARY_NAMES) {
		let lib;
		try {
			lib = dlopen(name, {
				secp256k1_context_create: { args: [FFIType.u32], returns: FFIType.ptr },
				secp256k1_ec_pubkey_parse: {
					args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
					returns: FFIType.i32,
				},
				secp256k1_ec_pubkey_tweak_mul: {
					args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
					returns: FFIType.i32,
				},
				secp256k1_ec_pubkey_serialize: {
					args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32],
					returns: FFIType.i32,
				},
			});
		} catch {
			continue;
		}
		const f = lib.symbols;
		const ctx = f.secp256k1_context_create(CONTEXT_FLAGS);
		if (!ctx) continue;
		const pubkey = new Uint8Array(PUBKEY_STRUCT_LEN);
		const outLen = new BigUint64Array(1);
		const multiply: PointMultiplier = (point, scalar) => {
			if (point.length !== 33 || (point[0] !== 0x02 && point[0] !== 0x03)) {
				throw new Error("Expected a 33-byte compressed point");
			}
			if (scalar.length !== 32) throw new Error("Expected a 32-byte scalar");
			try {
				if (f.secp256k1_ec_pubkey_parse(ctx, pubkey, point, 33) !== 1) {
					throw new Error("Invalid curve point");
				}
				// Fails for a scalar of 0 or >= n, the range `toScalarBigInt` refuses too.
				if (f.secp256k1_ec_pubkey_tweak_mul(ctx, pubkey, scalar) !== 1) {
					throw new Error("Invalid scalar: value must be in range [1, n - 1]");
				}
				const out = new Uint8Array(33);
				outLen[0] = 33n;
				if (f.secp256k1_ec_pubkey_serialize(ctx, out, outLen, pubkey, EC_COMPRESSED) !== 1) {
					throw new Error("Point serialization failed");
				}
				return out;
			} finally {
				pubkey.fill(0);
			}
		};
		// Never trust a library that computes wrong: 3 · G must come out right.
		const g = secp256k1.Point.BASE.toRawBytes(true);
		const three = numberToBytesBE(3n, 32);
		const expected = secp256k1.Point.BASE.multiply(3n).toRawBytes(true);
		try {
			const got = multiply(g, three);
			if (!got.every((b, i) => b === expected[i])) continue;
		} catch {
			continue;
		}
		loaded = { multiply, library: name };
		return loaded;
	}
	return loaded;
}

const multiplyJs: PointMultiplier = (point, scalar) =>
	secp256k1.Point.fromHex(point).multiply(toScalarBigInt(scalar)).toRawBytes(true);

/** Which implementation runs: the library loaded, or "javascript". */
export function pointMultiplierBackend(): string {
	return loadNative()?.library ?? "javascript";
}

/** `point · scalar`, 33-byte compressed; throws for an invalid point or a scalar outside [1, n - 1]. */
export function multiplyPoint(point: Uint8Array, scalar: Uint8Array): Uint8Array {
	return (loadNative()?.multiply ?? multiplyJs)(point, scalar);
}

function scalarBytes(scalar: bigint | Uint8Array): Uint8Array {
	return typeof scalar === "bigint" ? numberToBytesBE(toScalarBigInt(scalar), 32) : scalar;
}

/** `computeTxTweak`, with `input_hash · A` in libsecp256k1 when it is available. */
export function computeTxTweak(tx: SpTransaction | string): TxTweakResult | null {
	if (!loadNative()) return computeTxTweakJs(tx);
	const inputs = computeTxInputs(tx);
	if (!inputs) return null;
	return { ...inputs, tweak: multiplyPoint(inputs.A, inputs.inputHash) };
}

/** `matchTxForRecipient`, with `S = b_scan · tweak` in libsecp256k1 when it is available. */
export function matchTxForRecipient(
	tx: SpTransaction | string,
	tweak: Uint8Array,
	b_scan: bigint | Uint8Array,
	B_spend: Uint8Array,
	labels?: number[] | Map<string, { labelIndex: number; labelTweak: bigint }>,
	kMax = K_MAX,
): SpRecipientMatch[] {
	if (!loadNative()) return matchTxForRecipientJs(tx, tweak, b_scan, B_spend, labels, kMax);
	const scalar = scalarBytes(b_scan);
	let S: Uint8Array;
	try {
		S = multiplyPoint(tweak, scalar);
	} finally {
		if (scalar !== b_scan) scalar.fill(0);
	}
	const labelMap = Array.isArray(labels) ? precomputeLabelPoints(b_scan, labels) : labels;
	return matchTxWithSharedSecret(tx, S, B_spend, labelMap, kMax);
}

/** Use the JavaScript versions from now on, or look for the library again; for tests. */
export function setNativeSecp256k1ForTesting(enabled: boolean): void {
	loaded = enabled ? undefined : null;
}
