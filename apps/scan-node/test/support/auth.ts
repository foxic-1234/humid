// Test-only: the wallet's side of scan node authentication, shaped for terse test requests.
import { computeAccountId as accountIdOfBytes, signScanRequest } from "@humid/sp-core";
import { hexToBytes } from "@noble/hashes/utils.js";

/** account_id for a scan public key given as hex or bytes. */
export function computeAccountId(network: string, scanPubkey: Uint8Array | string): string {
	return accountIdOfBytes(
		network,
		typeof scanPubkey === "string" ? hexToBytes(scanPubkey) : scanPubkey,
	);
}

/** X-SP-* headers signed with `scanPrivHex`; `path` may carry the query string. */
export function createSchnorrAuthHeaders(options: {
	body?: string | Uint8Array | null;
	method: string;
	network?: string;
	nonce?: string;
	path: string;
	scanPrivHex: string;
	search?: string;
	timestampSec?: number;
}): Record<string, string> {
	const queryAt = options.path.indexOf("?");
	return signScanRequest({
		body: options.body,
		method: options.method,
		network: options.network ?? "",
		nonceHex: options.nonce,
		path: queryAt === -1 ? options.path : options.path.slice(0, queryAt),
		scanPriv: hexToBytes(options.scanPrivHex),
		search: options.search ?? (queryAt === -1 ? "" : options.path.slice(queryAt)),
		timestampSec: options.timestampSec,
	});
}
