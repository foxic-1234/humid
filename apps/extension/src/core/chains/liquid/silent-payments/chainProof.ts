import { fetchFromExplorer } from "./explorer";

/**
 * Whether a transaction is on the explorer's chain or in its mempool, asked without naming it: the
 * requests name a block (`/block-height`, `/block/{hash}`, `/block/{hash}/txids`) or nothing
 * (`/mempool/txids`), so the explorer learns at most which block holds something for the wallet,
 * among all of its transactions. The node that reported the transaction sends it whole, so the
 * explorer is never asked for it.
 */

export type TxLocation =
	| { confirmed: true; blockHeight: number; blockHash: string; blockTime: number | null }
	| { confirmed: false };

/** The explorer's answer: where the transaction is, "absent" if not there, null without an answer. */
export type TxLookup = TxLocation | "absent" | null;

const HEX32 = /^[0-9a-f]{64}$/;
const MEMPOOL_CACHE_MS = 10_000;
const MAX_CACHED_BLOCKS = 64;

type CachedBlock = { txids: Set<string>; time: number | null };

const blocks = new Map<string, Promise<CachedBlock | null>>();
let mempool: { api: string; at: number; txids: Promise<Set<string> | null> } | undefined;

export function resetChainProofForTesting(): void {
	blocks.clear();
	mempool = undefined;
}

async function getText(url: string): Promise<{ status: number; text: string } | null> {
	try {
		const res = await fetchFromExplorer(url);
		return { status: res.status, text: await res.text() };
	} catch {
		return null;
	}
}

/** Hash of the explorer's block at `height`; "absent" past its tip. */
async function hashAt(api: string, height: number): Promise<string | "absent" | null> {
	const res = await getText(`${api}/block-height/${height}`);
	if (!res) return null;
	if (res.status === 404) return "absent";
	const hash = res.text.trim().toLowerCase();
	return res.status === 200 && HEX32.test(hash) ? hash : null;
}

/** The txids and time of block `hash`, cached: a block's txids never change. */
function blockContents(api: string, hash: string): Promise<CachedBlock | null> {
	const key = `${api} ${hash}`;
	let cached = blocks.get(key);
	if (!cached) {
		cached = (async () => {
			const [txids, header] = await Promise.all([
				getText(`${api}/block/${hash}/txids`),
				getText(`${api}/block/${hash}`),
			]);
			if (txids?.status !== 200 || header?.status !== 200) return null;
			try {
				const list = JSON.parse(txids.text) as unknown;
				const info = JSON.parse(header.text) as { id?: unknown; timestamp?: unknown };
				if (!Array.isArray(list) || !list.every((t) => typeof t === "string" && HEX32.test(t))) {
					return null;
				}
				if (info.id !== hash) return null;
				return {
					txids: new Set(list as string[]),
					time: typeof info.timestamp === "number" ? info.timestamp : null,
				};
			} catch {
				return null;
			}
		})();
		blocks.set(key, cached);
		if (blocks.size > MAX_CACHED_BLOCKS) blocks.delete(blocks.keys().next().value!);
		// A failed answer is asked again next time.
		const entry = cached;
		void entry.then((b) => {
			if (!b && blocks.get(key) === entry) blocks.delete(key);
		});
	}
	return cached;
}

/** Every txid of the explorer's mempool, cached for a few seconds. */
function mempoolTxids(api: string): Promise<Set<string> | null> {
	if (mempool && mempool.api === api && Date.now() - mempool.at < MEMPOOL_CACHE_MS) {
		return mempool.txids;
	}
	const txids = (async () => {
		const res = await getText(`${api}/mempool/txids`);
		if (res?.status !== 200) return null;
		try {
			const list = JSON.parse(res.text) as unknown;
			if (!Array.isArray(list)) return null;
			return new Set(list.filter((t): t is string => typeof t === "string" && HEX32.test(t)));
		} catch {
			return null;
		}
	})();
	mempool = { api, at: Date.now(), txids };
	void txids.then((t) => {
		if (!t && mempool?.txids === txids) mempool = undefined;
	});
	return txids;
}

/** Whether the explorer's block at `height` lists `txid`; null without an answer. */
export async function inBlockAt(
	api: string,
	txid: string,
	height: number,
): Promise<boolean | null> {
	if (!Number.isSafeInteger(height) || height < 0) return false;
	const hash = await hashAt(api, height);
	if (hash === null) return null;
	if (hash === "absent") return false;
	const block = await blockContents(api, hash);
	return block ? block.txids.has(txid.toLowerCase()) : null;
}

/** Whether the explorer's mempool lists `txid`; null without an answer. */
export async function inMempool(api: string, txid: string): Promise<boolean | null> {
	const txids = await mempoolTxids(api);
	return txids ? txids.has(txid.toLowerCase()) : null;
}

/**
 * Where `txid` is: in the block the node names (`claim`) if that block is on the explorer's chain
 * and lists it, or in the explorer's mempool when the node names no block.
 */
export async function locateTx(
	api: string,
	txid: string,
	claim: { blockHeight: number; blockHash: string } | null,
): Promise<TxLookup> {
	const id = txid.toLowerCase();
	if (!claim) {
		const txids = await mempoolTxids(api);
		if (!txids) return null;
		return txids.has(id) ? { confirmed: false } : "absent";
	}
	const claimed = claim.blockHash.toLowerCase();
	if (!Number.isSafeInteger(claim.blockHeight) || claim.blockHeight < 0 || !HEX32.test(claimed)) {
		return "absent";
	}
	const hash = await hashAt(api, claim.blockHeight);
	if (hash === null) return null;
	if (hash === "absent" || hash !== claimed) return "absent";
	const block = await blockContents(api, hash);
	if (!block) return null;
	if (!block.txids.has(id)) return "absent";
	return {
		confirmed: true,
		blockHeight: claim.blockHeight,
		blockHash: hash,
		blockTime: block.time,
	};
}
