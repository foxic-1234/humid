/**
 * Scan node request authentication (docs/scan-node-protocol.md, Section 3), shared by the wallet
 * that signs requests and the scan node that verifies them, so the two cannot drift apart.
 * Not part of ELIP-352.
 */
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { AUTH_TAG, taggedHash } from "./crypto";

export const EMPTY_BODY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** account_id = sha256(network || scan_pubkey), lowercase hex (ADR-D4). */
export function computeAccountId(network: string, scanPubkey: Uint8Array): string {
	const netBytes = new TextEncoder().encode(network);
	const msg = new Uint8Array(netBytes.length + scanPubkey.length);
	msg.set(netBytes);
	msg.set(scanPubkey, netBytes.length);
	return bytesToHex(sha256(msg));
}

/** Lowercase hex sha256 of the request body; an absent or empty body hashes as empty. */
export function computeBodyHash(body?: string | Uint8Array | null): string {
	if (!body || body.length === 0) {
		return EMPTY_BODY_SHA256;
	}
	return bytesToHex(sha256(typeof body === "string" ? new TextEncoder().encode(body) : body));
}

export type ScanAuthRequest = {
	bodyHash: string;
	method: string;
	network: string;
	nonce: string;
	path: string; // URL pathname, without the query
	search: string; // "" or the query starting with "?", as `URL.search` gives it
	timestamp: string;
};

/**
 * digest = taggedHash("LiquidSilentPayments/Auth",
 *   METHOD \n path \n search \n bodyHash \n timestamp \n nonce \n network)
 */
export function computeScanAuthDigest(request: ScanAuthRequest): Uint8Array {
	if (request.path.includes("?")) {
		throw new Error("Scan auth: path must not contain a query; pass it as `search`");
	}
	if (request.search !== "" && !request.search.startsWith("?")) {
		throw new Error('Scan auth: search must be empty or start with "?"');
	}
	const canonical = [
		request.method.toUpperCase(),
		request.path,
		request.search,
		request.bodyHash.toLowerCase(),
		request.timestamp,
		request.nonce.toLowerCase(),
		request.network,
	].join("\n");
	return taggedHash(AUTH_TAG, new TextEncoder().encode(canonical));
}

/** The X-SP-* headers of a request signed with b_scan (BIP-340 Schnorr over the digest). */
export function signScanRequest(options: {
	body?: string | Uint8Array | null;
	method: string;
	network: string;
	nonceHex?: string;
	path: string;
	scanPriv: Uint8Array;
	search?: string;
	timestampSec?: number;
}): Record<string, string> {
	const timestamp = (options.timestampSec ?? Math.floor(Date.now() / 1000)).toString();
	const nonce = options.nonceHex ?? bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
	const digest = computeScanAuthDigest({
		bodyHash: computeBodyHash(options.body),
		method: options.method,
		network: options.network,
		nonce,
		path: options.path,
		search: options.search ?? "",
		timestamp,
	});
	return {
		"X-SP-Nonce": nonce,
		"X-SP-Sig": bytesToHex(schnorr.sign(digest, options.scanPriv)),
		"X-SP-Timestamp": timestamp,
	};
}
