import { computeAccountId, signScanRequest } from "@humid/sp-core";
import { bytesToHex } from "@noble/hashes/utils.js";

import type { LiquidChainRecord, LiquidNetworkKind } from "../chains/LiquidChainRecord";
import { fetchWithTimeout } from "./explorer";
import { SP_CHANGE_LABEL_INDICES } from "./labelLimits";
import { consentedScanNodeUrl } from "./scanSource";
import type { SilentPaymentRecipientKeys } from "./types";

/**
 * The label list the node must scan for: the change label plus the user's labels. The node
 * replaces its list with what it is sent, so every PUT and PATCH carries the whole of it.
 */
export function scanNodeLabelIndices(userLabelIndices: readonly number[] = []): number[] {
	return [...new Set([...SP_CHANGE_LABEL_INDICES, ...userLabelIndices])].toSorted((a, b) => a - b);
}

export interface ScanNodeEvent {
	seq: number;
	type: "found" | "confirmed" | "spent" | "reorged" | "dropped";
	txid: string;
	vout: number;
	k?: number;
	labelIndex?: number | null;
	blockHeight?: number | null;
	blockHash?: string | null;
	blockTime?: number | null;
	spentInTxid?: string | null;
	prevTxHexes?: string[] | null;
	/** The transaction of a `found` or `confirmed` event, so the explorer is not asked for it. */
	txHex?: string | null;
	/** The spending transaction of a `spent` event. */
	spentInTxHex?: string | null;
}

export interface ScanNodeEventsResponse {
	events: ScanNodeEvent[];
	nextSeq: number;
	hasMore: boolean;
	/**
	 * The node sends every event's transaction it has: an event without one names a transaction its
	 * elementsd does not know. Absent from older nodes, whose events are checked by txid.
	 */
	eventTxs?: boolean;
}

export interface ScanNodeStatusResponse {
	accountId: string;
	network?: string;
	state: "live" | "backfilling" | "registered";
	tipHeight: number;
	liveHeight: number;
	backfillHeight: number;
	birthdayHeight: number;
	/** The labels the node scans for; absent from nodes that predate it. */
	labelIndices?: number[];
	totalEvents?: number;
}

export class ScanNodeHttpError extends Error {
	constructor(
		message: string,
		public status: number,
		public responseBody?: string,
	) {
		super(message);
		this.name = "ScanNodeHttpError";
	}
}

type ScanNodeNetwork = `liquid-${LiquidNetworkKind}`;

/** The name a scan node knows the chain's network by. */
export function resolveScanNodeNetwork(
	chain: Pick<LiquidChainRecord, "settings">,
): ScanNodeNetwork {
	return `liquid-${chain.settings.network}`;
}

export type ScanNodeInfo = {
	network: string;
	/** The lowest block the node has indexed: it cannot look for payments below it. */
	startHeight: number;
	tipHeight: number;
};

/** What the node serves (GET /v1/info, unauthenticated). */
export async function fetchScanNodeInfo(nodeUrl: string): Promise<ScanNodeInfo> {
	const res = await fetchWithTimeout(`${nodeUrl}/v1/info`, { credentials: "omit" }, 5000);
	if (!res.ok) throw new ScanNodeHttpError("The scan node refused the request", res.status);
	const info = (await res.json()) as Partial<ScanNodeInfo> | null;
	if (
		typeof info?.network !== "string" ||
		!Number.isSafeInteger(info.startHeight) ||
		!Number.isSafeInteger(info.tipHeight)
	) {
		throw new Error("This server is not a Humid scan node");
	}
	return info as ScanNodeInfo;
}

/** One wallet account as the scan node sees it: where it lives, its id and its signing key. */
export type ScanNodeAccount = {
	accountId: string;
	keys: SilentPaymentRecipientKeys;
	network: ScanNodeNetwork;
	nodeUrl: string;
};

export function resolveScanNodeAccount(
	chain: LiquidChainRecord,
	keys: SilentPaymentRecipientKeys,
): ScanNodeAccount {
	if (keys.scanKey.privateKey.length !== 32 || keys.spendKey.publicKey.length !== 33) {
		throw new Error("[sp-scan-node] Invalid Silent Payment recipient keys");
	}
	// b_scan goes only to the node the user consented to.
	const nodeUrl = consentedScanNodeUrl(chain.settings);
	if (!nodeUrl) {
		throw new Error(
			`[sp-scan-node] No scan node with the user's consent is configured for chain ${chain.id}`,
		);
	}
	const network = resolveScanNodeNetwork(chain);
	return {
		accountId: computeAccountId(network, keys.scanKey.publicKey),
		keys,
		network,
		nodeUrl,
	};
}

/** The node's own words for a refusal, if it sent any. */
function describeRefusal(status: number, body: string): string {
	if (status === 429) return "The scan node is limiting requests; it is asked again shortly.";
	try {
		const { error } = JSON.parse(body) as { error?: { message?: unknown } };
		if (typeof error?.message === "string") return `The scan node refused: ${error.message}`;
	} catch {
		// Not the node's JSON: a proxy answered.
	}
	return `The scan node answered with status ${status}`;
}

/** Signed request to `/v1/accounts/{accountId}{subPath}`; a non-2xx answer throws ScanNodeHttpError. */
async function scanNodeRequest<T>(
	account: ScanNodeAccount,
	method: "GET" | "PUT" | "PATCH" | "DELETE",
	subPath: string,
	options: { body?: unknown; search?: string; timeoutMs?: number } = {},
): Promise<T> {
	const path = `/v1/accounts/${account.accountId}${subPath}`;
	const search = options.search ?? "";
	const body = options.body === undefined ? undefined : JSON.stringify(options.body);
	const authHeaders = signScanRequest({
		body,
		method,
		network: account.network,
		path,
		scanPriv: account.keys.scanKey.privateKey,
		search,
	});

	const res = await fetchWithTimeout(
		`${account.nodeUrl}${path}${search}`,
		{
			body,
			headers: body ? { "Content-Type": "application/json", ...authHeaders } : authHeaders,
			method,
		},
		options.timeoutMs ?? 5000,
	);

	if (!res.ok) {
		const errText = await res.text().catch(() => "");
		throw new ScanNodeHttpError(describeRefusal(res.status, errText), res.status, errText);
	}

	return (await res.json()) as T;
}

/**
 * Register the account (PUT); idempotent on the node. Registers the change label m = 0 and the
 * user's labels.
 */
export function registerScanNodeAccount(
	account: ScanNodeAccount,
	birthdayHeight: number | undefined,
	userLabelIndices: readonly number[] = [],
): Promise<ScanNodeStatusResponse> {
	return scanNodeRequest(account, "PUT", "", {
		body: {
			...(birthdayHeight !== undefined ? { birthdayHeight } : {}),
			labelIndices: scanNodeLabelIndices(userLabelIndices),
			network: account.network,
			scanPriv: bytesToHex(account.keys.scanKey.privateKey),
			spendPub: bytesToHex(account.keys.spendKey.publicKey),
		},
	});
}

/** Scanning state and progress (GET /status); a 404 means the node does not know the account. */
export function fetchScanNodeStatus(account: ScanNodeAccount): Promise<ScanNodeStatusResponse> {
	return scanNodeRequest(account, "GET", "/status", { timeoutMs: 4000 });
}

/** One page of events after sequence number `since` (GET /events). */
export function fetchScanNodeEvents(
	account: ScanNodeAccount,
	since: number,
	limit = 100,
): Promise<ScanNodeEventsResponse> {
	return scanNodeRequest(account, "GET", "/events", { search: `?since=${since}&limit=${limit}` });
}

/** Move the account's birthday (PATCH), which makes the node search again from there. */
export function patchScanNodeBirthday(
	account: ScanNodeAccount,
	birthdayHeight: number,
	userLabelIndices?: readonly number[],
): Promise<ScanNodeStatusResponse> {
	return scanNodeRequest(account, "PATCH", "", {
		body: {
			birthdayHeight,
			...(userLabelIndices ? { labelIndices: scanNodeLabelIndices(userLabelIndices) } : {}),
		},
	});
}

/**
 * Replace the labels the node scans for (PATCH). The node does not backfill for them: a label is
 * registered before its address is shown, so nothing can have paid it earlier.
 */
export function patchScanNodeLabels(
	account: ScanNodeAccount,
	userLabelIndices: readonly number[],
): Promise<ScanNodeStatusResponse> {
	return scanNodeRequest(account, "PATCH", "", {
		body: { labelIndices: scanNodeLabelIndices(userLabelIndices) },
	});
}

/** Revoke the account and delete everything the node holds for it (DELETE). */
export function deleteScanNodeAccount(
	account: ScanNodeAccount,
): Promise<{ accountId: string; deleted: boolean }> {
	return scanNodeRequest(account, "DELETE", "");
}
