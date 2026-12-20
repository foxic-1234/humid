import type { LiquidChainRecord } from "../chains/LiquidChainRecord";
import { fetchWithTimeout } from "./explorer";

/**
 * A Silent Payments tweak server: per block, the tweak `input_hash · A` of each transaction that can
 * pay a Silent Payment, its Taproot outputs, and the spends of Taproot outputs. The wallet derives
 * `S = b_scan · tweak` itself; the server sees no key and every client asks for the same blocks.
 */

/** A transaction that can pay a Silent Payment: its tweak and its Taproot outputs `[vout, x-only]`. */
export type TweakServerTx = { txid: string; tweak: string; outs: Array<[number, string]> };

/** A spend of a Taproot output: `[txid, vout, spending txid, fee in sats or null]`. */
export type TweakServerSpend = [string, number, string, string | null];

export type TweakServerBlock = {
	height: number;
	hash: string;
	prev: string;
	time: number;
	txs: TweakServerTx[];
	spends: TweakServerSpend[];
};

export type TweakServerInfo = {
	network: string;
	/** The lowest block the server has indexed; null before its first. */
	startHeight: number | null;
	tip: { height: number; hash: string } | null;
};

/** Most blocks one request asks for (the server's own cap). */
export const TWEAK_SERVER_MAX_BLOCKS = 1000;
/** A range of a few hundred blocks is a few hundred kilobytes on mainnet. */
const TWEAK_SERVER_TIMEOUT_MS = 30_000;

const HEX32 = /^[0-9a-f]{64}$/;
const TWEAK = /^0[23][0-9a-f]{64}$/;
const SATS = /^\d{1,16}$/;

async function getJson(url: string): Promise<unknown> {
	const res = await fetchWithTimeout(url, { credentials: "omit" }, TWEAK_SERVER_TIMEOUT_MS);
	if (!res.ok) throw new Error(`Tweak server returned status ${res.status} for ${url}`);
	return res.json();
}

export async function fetchTweakServerInfo(api: string): Promise<TweakServerInfo> {
	const info = (await getJson(`${api}/info`)) as Partial<TweakServerInfo> | null;
	const tip = info?.tip;
	if (
		!info ||
		typeof info.network !== "string" ||
		!(info.startHeight === null || Number.isSafeInteger(info.startHeight)) ||
		!(
			tip === null ||
			(typeof tip === "object" &&
				Number.isSafeInteger(tip?.height) &&
				typeof tip?.hash === "string" &&
				HEX32.test(tip.hash))
		)
	) {
		throw new Error("Tweak server sent an invalid /info answer");
	}
	return info as TweakServerInfo;
}

const isIndex = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

function isTx(tx: unknown): tx is TweakServerTx {
	const t = tx as TweakServerTx;
	return (
		typeof t === "object" &&
		t !== null &&
		typeof t.txid === "string" &&
		HEX32.test(t.txid) &&
		typeof t.tweak === "string" &&
		TWEAK.test(t.tweak) &&
		Array.isArray(t.outs) &&
		t.outs.length > 0 &&
		t.outs.every(
			(o) => Array.isArray(o) && isIndex(o[0]) && typeof o[1] === "string" && HEX32.test(o[1]),
		)
	);
}

function isSpend(s: unknown): s is TweakServerSpend {
	const [txid, vout, spender, fee] = Array.isArray(s) ? s : [];
	return (
		typeof txid === "string" &&
		HEX32.test(txid) &&
		isIndex(vout) &&
		typeof spender === "string" &&
		HEX32.test(spender) &&
		(fee === null || (typeof fee === "string" && SATS.test(fee)))
	);
}

/**
 * Blocks `from..to` from the tweak server, checked to be exactly those heights, well formed, and to
 * link into one chain. Nothing here checks them against the chain itself: the caller anchors the top
 * to a hash it trusts, and a block it acts on is fetched raw and checked against its hash.
 */
export async function fetchTweakServerBlocks(
	api: string,
	from: number,
	to: number,
): Promise<TweakServerBlock[]> {
	if (to < from || to - from + 1 > TWEAK_SERVER_MAX_BLOCKS) {
		throw new Error(`Invalid tweak server range ${from}..${to}`);
	}
	const body = (await getJson(`${api}/blocks/${from}/${to}`)) as { blocks?: unknown } | null;
	const blocks = body?.blocks;
	if (!Array.isArray(blocks) || blocks.length !== to - from + 1) {
		throw new Error(`Tweak server sent no blocks or the wrong number for ${from}..${to}`);
	}
	blocks.forEach((b: TweakServerBlock, i) => {
		const valid =
			typeof b === "object" &&
			b !== null &&
			b.height === from + i &&
			typeof b.hash === "string" &&
			HEX32.test(b.hash) &&
			typeof b.prev === "string" &&
			(HEX32.test(b.prev) || (b.height === 0 && b.prev === "")) &&
			isIndex(b.time) &&
			Array.isArray(b.txs) &&
			b.txs.every(isTx) &&
			Array.isArray(b.spends) &&
			b.spends.every(isSpend);
		if (!valid) throw new Error(`Tweak server sent an invalid block at ${from + i}`);
		if (i > 0 && b.prev !== (blocks[i - 1] as TweakServerBlock).hash) {
			throw new Error(`Tweak server block ${b.height} does not link to the one below`);
		}
	});
	return blocks as TweakServerBlock[];
}

/** An unconfirmed transaction with a Taproot output or spend, with its serialization. */
export type TweakServerMempoolTx = {
	txid: string;
	/** Null when the transaction cannot pay a Silent Payment. */
	tweak: string | null;
	outs: Array<[number, string]>;
	spends: Array<[string, number]>;
	hex: string;
};

const HEX = /^(?:[0-9a-f]{2})+$/;

function isMempoolTx(tx: unknown): tx is TweakServerMempoolTx {
	const t = tx as TweakServerMempoolTx;
	return (
		typeof t === "object" &&
		t !== null &&
		typeof t.txid === "string" &&
		HEX32.test(t.txid) &&
		(t.tweak === null || (typeof t.tweak === "string" && TWEAK.test(t.tweak))) &&
		Array.isArray(t.outs) &&
		t.outs.every(
			(o) => Array.isArray(o) && isIndex(o[0]) && typeof o[1] === "string" && HEX32.test(o[1]),
		) &&
		Array.isArray(t.spends) &&
		t.spends.every(
			(s) => Array.isArray(s) && typeof s[0] === "string" && HEX32.test(s[0]) && isIndex(s[1]),
		) &&
		typeof t.hex === "string" &&
		HEX.test(t.hex)
	);
}

export type TweakServerMempool =
	| { txs: TweakServerMempoolTx[]; truncated: boolean; etag: string | null }
	| { notModified: true };

/**
 * The server's mempool: unconfirmed transactions with a Taproot output or spend; null from a server
 * without the endpoint (404). Each one's txid is checked against its serialization by the caller,
 * which scans the serialization, not `outs`. With the `etag` of the list the caller has, an
 * unchanged list is not downloaded again (`notModified`).
 */
export async function fetchTweakServerMempool(
	api: string,
	etag?: string,
): Promise<TweakServerMempool | null> {
	const url = `${api}/mempool`;
	const res = await fetchWithTimeout(
		url,
		{ credentials: "omit", ...(etag ? { headers: { "If-None-Match": etag } } : {}) },
		TWEAK_SERVER_TIMEOUT_MS,
	);
	if (res.status === 304 && etag) return { notModified: true };
	if (res.status === 404) return null;
	if (!res.ok) throw new Error(`Tweak server returned status ${res.status} for ${url}`);
	const body = (await res.json()) as { txs?: unknown; truncated?: unknown } | null;
	if (!body || !Array.isArray(body.txs) || typeof body.truncated !== "boolean") {
		throw new Error("Tweak server sent an invalid /mempool answer");
	}
	if (!body.txs.every(isMempoolTx)) throw new Error("Tweak server sent an invalid mempool entry");
	return { txs: body.txs, truncated: body.truncated, etag: res.headers.get("ETag") };
}

/** The network name a tweak server reports for the chain's network. */
export function tweakServerServes(
	info: TweakServerInfo,
	chain: Pick<LiquidChainRecord, "settings">,
) {
	return info.network === chain.settings.network;
}
