import { describe, expect, it } from "bun:test";

import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

import {
	AUTH_TAG,
	computeAccountId,
	computeBodyHash,
	computeScanAuthDigest,
	EMPTY_BODY_SHA256,
	signScanRequest,
	taggedHash,
} from "./index";

const scanPriv = hexToBytes("11".repeat(32));
const scanXOnly = secp256k1.getPublicKey(scanPriv, true).slice(1);

/** Independent restatement of the protocol's canonical request digest. */
const canonicalDigest = (parts: string[]) =>
	taggedHash(AUTH_TAG, new TextEncoder().encode(parts.join("\n")));

describe("scan node request authentication", () => {
	it("account_id = sha256(network || scan_pubkey)", () => {
		const scanPub = secp256k1.getPublicKey(scanPriv, true);
		const expected = bytesToHex(
			sha256(new Uint8Array([...new TextEncoder().encode("liquid-mainnet"), ...scanPub])),
		);
		expect(computeAccountId("liquid-mainnet", scanPub)).toBe(expected);
		expect(computeAccountId("liquid-testnet", scanPub)).not.toBe(expected);
	});

	it("hashes an absent or empty body as the empty string", () => {
		for (const body of ["", undefined, null, new Uint8Array()]) {
			expect(computeBodyHash(body)).toBe(EMPTY_BODY_SHA256);
		}
		expect(EMPTY_BODY_SHA256).toBe(bytesToHex(sha256(new Uint8Array())));
		expect(computeBodyHash('{"test":true}')).toBe(
			bytesToHex(sha256(new TextEncoder().encode('{"test":true}'))),
		);
	});

	it("signs the canonical request with the scan key", () => {
		const headers = signScanRequest({
			method: "get",
			network: "liquid-testnet",
			nonceHex: "01".repeat(16),
			path: "/v1/accounts/123/status",
			scanPriv,
			timestampSec: 1700000000,
		});

		expect(headers["X-SP-Timestamp"]).toBe("1700000000");
		expect(headers["X-SP-Nonce"]).toBe("01".repeat(16));
		const digest = canonicalDigest([
			"GET",
			"/v1/accounts/123/status",
			"",
			EMPTY_BODY_SHA256,
			"1700000000",
			"01".repeat(16),
			"liquid-testnet",
		]);
		expect(schnorr.verify(hexToBytes(headers["X-SP-Sig"]), digest, scanXOnly)).toBe(true);
	});

	it("covers query string, body hash and network in the signed digest", () => {
		const body = '{"birthdayHeight":5}';
		const headers = signScanRequest({
			body,
			method: "PATCH",
			network: "liquid-mainnet",
			nonceHex: "02".repeat(16),
			path: "/v1/accounts/123/events",
			scanPriv,
			search: "?since=10&limit=50",
			timestampSec: 1700000000,
		});
		const parts = [
			"PATCH",
			"/v1/accounts/123/events",
			"?since=10&limit=50",
			computeBodyHash(body),
			"1700000000",
			"02".repeat(16),
			"liquid-mainnet",
		];
		const sig = hexToBytes(headers["X-SP-Sig"]);
		expect(schnorr.verify(sig, canonicalDigest(parts), scanXOnly)).toBe(true);

		// Changing any one field breaks the signature.
		for (let i = 1; i < parts.length; i++) {
			const altered = parts.with(i, i === 2 ? "?since=11&limit=50" : `${parts[i]}0`);
			expect(schnorr.verify(sig, canonicalDigest(altered), scanXOnly)).toBe(false);
		}
	});

	it("refuses a path with a query and a search without '?'", () => {
		const request = {
			bodyHash: EMPTY_BODY_SHA256,
			method: "GET",
			network: "liquid-testnet",
			nonce: "03".repeat(16),
			path: "/v1/accounts/123/events",
			search: "",
			timestamp: "1700000000",
		};
		expect(() => computeScanAuthDigest({ ...request, path: `${request.path}?since=1` })).toThrow(
			"path must not contain a query",
		);
		expect(() => computeScanAuthDigest({ ...request, search: "since=1" })).toThrow(
			'search must be empty or start with "?"',
		);
	});
});
