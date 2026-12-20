import { computeBodyHash, computeScanAuthDigest } from "@humid/sp-core";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hexToBytes } from "@noble/hashes/utils.js";

import { defaultReplayCache, type ReplayCache } from "./replayCache";

export interface AuthHeaders {
	timestamp: string;
	nonce: string;
	sig: string;
}

export interface VerificationResult {
	valid: boolean;
	errorCode?: string;
	errorMessage?: string;
}

/**
 * Verify request against BIP-340 Schnorr signature and account's scan_pubkey.
 * `path` is the URL pathname and `options.search` the URL query (`URL.search`).
 */
export function verifySchnorrSignature(
	method: string,
	path: string,
	body: string | Uint8Array | null | undefined,
	headers: {
		timestamp?: string | null;
		nonce?: string | null;
		sig?: string | null;
	},
	accountId: string,
	scanPubkeyHex: string,
	options: {
		network?: string;
		nowSec?: number;
		replayCache?: ReplayCache;
		search?: string;
		timestampToleranceSec?: number;
	} = {},
): VerificationResult {
	const { timestamp, nonce, sig } = headers;

	if (!timestamp || !nonce || !sig) {
		return {
			valid: false,
			errorCode: "MISSING_AUTH_HEADERS",
			errorMessage:
				"Request is missing required auth headers: X-SP-Timestamp, X-SP-Nonce, or X-SP-Sig",
		};
	}

	// 1. Clock skew check (|T - now| <= tolerance)
	const parsedTimestamp = Number.parseInt(timestamp, 10);
	if (Number.isNaN(parsedTimestamp)) {
		return {
			valid: false,
			errorCode: "EXPIRED_TIMESTAMP",
			errorMessage: "X-SP-Timestamp is not a valid integer UNIX timestamp",
		};
	}

	const now = options.nowSec ?? Math.floor(Date.now() / 1000);
	const tolerance = options.timestampToleranceSec ?? 300;
	if (Math.abs(parsedTimestamp - now) > tolerance) {
		return {
			valid: false,
			errorCode: "EXPIRED_TIMESTAMP",
			errorMessage: `Request timestamp out of bounds (${Math.abs(parsedTimestamp - now)}s > ${tolerance}s)`,
		};
	}

	// 2. Nonce format check (16-32 bytes hex = 32-64 chars)
	const lowerNonce = nonce.toLowerCase();
	if (!/^[0-9a-f]{32,64}$/.test(lowerNonce)) {
		return {
			valid: false,
			errorCode: "INVALID_PAYLOAD",
			errorMessage: "X-SP-Nonce must be 32 to 64 hexadecimal characters",
		};
	}

	// 3. Anti-replay cache check
	const cache = options.replayCache ?? defaultReplayCache;
	if (cache.has(accountId, lowerNonce)) {
		return {
			valid: false,
			errorCode: "REPLAYED_NONCE",
			errorMessage: "Nonce has already been used within the active window",
		};
	}

	// 4. Validate signature format (64 bytes = 128 hex chars)
	const lowerSig = sig.toLowerCase();
	if (!/^[0-9a-f]{128}$/.test(lowerSig)) {
		return {
			valid: false,
			errorCode: "INVALID_SIGNATURE",
			errorMessage: "X-SP-Sig must be a 128-hex character BIP-340 Schnorr signature",
		};
	}

	// 5. Compute canonical digest
	const digest = computeScanAuthDigest({
		bodyHash: computeBodyHash(body),
		method,
		network: options.network ?? "",
		nonce: lowerNonce,
		path,
		search: options.search ?? "",
		timestamp,
	});

	// 6. Verify Schnorr signature with x-only pubkey (32 bytes)
	// scanPubkeyHex is 33 bytes compressed (02... or 03...). The x-only pubkey is bytes 1..32 (hex slice 2..66)
	const xOnlyPubkeyHex = scanPubkeyHex.length === 66 ? scanPubkeyHex.slice(2) : scanPubkeyHex;

	try {
		const isSigValid = schnorr.verify(hexToBytes(lowerSig), digest, hexToBytes(xOnlyPubkeyHex));
		if (!isSigValid) {
			return {
				valid: false,
				errorCode: "INVALID_SIGNATURE",
				errorMessage: "BIP-340 Schnorr signature verification failed against scan_pubkey",
			};
		}
	} catch {
		return {
			valid: false,
			errorCode: "INVALID_SIGNATURE",
			errorMessage: "Malformed signature or public key during Schnorr verification",
		};
	}

	// Record in replay cache upon successful verification
	const recorded = cache.record(accountId, lowerNonce);
	if (!recorded) {
		return {
			valid: false,
			errorCode: "REPLAYED_NONCE",
			errorMessage: "Nonce has already been used within the active window",
		};
	}

	return { valid: true };
}
