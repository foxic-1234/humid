import { parseRawElementsTransaction } from "@humid/sp-core";

import type { DatabaseAdapter, EventRecord } from "../db/types";
import { type ElementsRpcClient, isTxNotFoundError } from "../elements/rpcClient";
import { logger } from "../logger/sanitizedLogger";

// In-memory cache for raw transaction hexes
const rawTxHexCache = new Map<string, string>();
const MAX_RAW_HEX_CACHE = 1000;

/**
 * Raw hex of `txid` from the cache or elementsd (-txindex); undefined if elementsd knows no such
 * transaction. Any other failure throws: the client must not take a missing transaction for one
 * the node could not reach, or it would ask an explorer for it by txid.
 */
async function getRawTxHex(
	rpcClient: ElementsRpcClient,
	txid: string,
): Promise<string | undefined> {
	const cached = rawTxHexCache.get(txid);
	if (cached) return cached;
	try {
		const fetched = await rpcClient.getRawTransaction(txid, false);
		const hex = typeof fetched === "string" ? fetched : fetched?.hex;
		if (typeof hex !== "string") return undefined;
		if (rawTxHexCache.size >= MAX_RAW_HEX_CACHE) {
			const first = rawTxHexCache.keys().next().value;
			if (first) rawTxHexCache.delete(first);
		}
		rawTxHexCache.set(txid, hex);
		return hex;
	} catch (err) {
		if (!isTxNotFoundError(err)) throw err;
		logger.debug(`No raw transaction ${txid}`, err);
		return undefined;
	}
}

/**
 * Raw hexes of the transactions spent by `txid`: hints that spare the client explorer lookups of
 * the prevouts. The client checks each hint's hash against its input's txid.
 */
async function getParentTxHexes(
	rpcClient: ElementsRpcClient,
	txid: string,
): Promise<string[] | undefined> {
	const rawTxHex = await getRawTxHex(rpcClient, txid);
	if (!rawTxHex) return undefined;
	let parentTxids: string[];
	try {
		parentTxids = parseRawElementsTransaction(rawTxHex)
			.vin.filter((v) => !v.isCoinbase && v.txid)
			.map((v) => v.txid);
	} catch (err) {
		logger.debug(`Could not parse raw transaction ${txid} to find its parents`, err);
		return undefined;
	}
	const parents: string[] = [];
	for (const parentTxid of parentTxids) {
		// A peg-in's parent is a Bitcoin transaction elementsd does not know.
		const hex = await getRawTxHex(rpcClient, parentTxid);
		if (hex) parents.push(hex);
	}
	return parents.length > 0 ? parents : undefined;
}

/** The events as served: each with its transaction (and its parents) or its spending transaction. */
async function withTransactions(
	rawEvents: EventRecord[],
	events: EventRecord[],
	db: DatabaseAdapter,
	rpcClient?: ElementsRpcClient,
): Promise<void> {
	for (const ev of rawEvents) {
		const funding = ev.type === "found" || ev.type === "confirmed";
		const prevTxHexes =
			funding && rpcClient ? await getParentTxHexes(rpcClient, ev.txid) : undefined;
		// The transaction itself, so the wallet need not ask an explorer for it by txid.
		const txHex = funding && rpcClient ? await getRawTxHex(rpcClient, ev.txid) : undefined;
		const spentInTxHex =
			ev.type === "spent" && ev.spentInTxid && rpcClient
				? await getRawTxHex(rpcClient, ev.spentInTxid)
				: undefined;

		let blockTime = ev.blockTime ?? null;
		if (blockTime === null && ev.blockHeight != null) {
			const b = db.getBlockByHeight(ev.blockHeight);
			if (b) {
				blockTime = b.timestamp;
			}
		}

		events.push({
			...ev,
			blockTime,
			prevTxHexes,
			...(txHex ? { txHex } : {}),
			...(spentInTxHex ? { spentInTxHex } : {}),
		});
	}
}

export async function handleGetEvents(
	accountId: string,
	url: URL,
	db: DatabaseAdapter,
	rpcClient?: ElementsRpcClient,
): Promise<{ status: number; body: any }> {
	const sinceParam = url.searchParams.get("since") ?? "0";
	const limitParam = url.searchParams.get("limit") ?? "100";

	const sinceSeq = Number.parseInt(sinceParam, 10);
	if (Number.isNaN(sinceSeq) || sinceSeq < 0) {
		return {
			status: 400,
			body: {
				error: {
					code: "INVALID_QUERY_PARAM",
					message: "Parameter 'since' must be a non-negative integer",
					details: null,
				},
			},
		};
	}

	let limit = Number.parseInt(limitParam, 10);
	if (Number.isNaN(limit) || limit <= 0) {
		return {
			status: 400,
			body: {
				error: {
					code: "INVALID_QUERY_PARAM",
					message: "Parameter 'limit' must be a positive integer",
					details: null,
				},
			},
		};
	}

	if (limit > 500) {
		limit = 500;
	}

	const rawEvents = db.getEventsSince(accountId, sinceSeq, limit);
	const events: EventRecord[] = [];

	try {
		await withTransactions(rawEvents, events, db, rpcClient);
	} catch (err) {
		logger.warn("Events: elementsd did not give a transaction", err);
		return {
			status: 503,
			body: {
				error: {
					code: "NODE_UNAVAILABLE",
					message: "The node could not read transactions from elementsd; try again later",
					details: null,
				},
			},
		};
	}

	// Update last_seen_at for retention tracking
	try {
		db.updateAccount(accountId, { lastSeenAt: new Date().toISOString() });
	} catch {
		// Ignore if account was deleted concurrently
	}

	const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : sinceSeq;
	const hasMore = events.length === limit;

	return {
		status: 200,
		body: {
			events,
			nextSeq: lastSeq,
			hasMore,
			// Events carry their transactions: one without was not found by elementsd.
			...(rpcClient ? { eventTxs: true } : {}),
		},
	};
}
