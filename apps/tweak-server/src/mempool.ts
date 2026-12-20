import { randomBytes } from "node:crypto";

import { indexTransaction } from "./blockIndex";
import type { ElementsRpcClient } from "./elements/rpcClient";
import type { ElementsRpcTx } from "./elements/types";
import { logger } from "./logger";

/**
 * A mempool transaction a wallet may care about: one with a Taproot output or a Taproot spend. The
 * wallet gets its serialization too, so it unblinds a payment without asking an explorer for that
 * one transaction, and every wallet downloads the same list.
 */
export type MempoolTx = {
	txid: string;
	/** `input_hash · A`, 33-byte point, hex; null when the transaction cannot pay. */
	tweak: string | null;
	/** Taproot outputs as `[vout, x-only key]`. */
	outs: Array<[number, string]>;
	/** Taproot outputs it spends, as `[txid, vout]`. */
	spends: Array<[string, number]>;
	hex: string;
};

export type MempoolIndexOptions = {
	policyAsset?: string;
	/** Most transactions served; a larger mempool is cut, and the answer says so. */
	maxTxs?: number;
	/** Most bytes of transactions served (confidential ones weigh kilobytes each); cut the same way. */
	maxBytes?: number;
	/** Most new transactions fetched per step, so one step never runs for long. */
	maxFetchPerStep?: number;
};

/** The transactions' serialization, as the answer's `hex`; elementsd's verbose answer carries it. */
function hexOf(tx: ElementsRpcTx): string {
	if (typeof tx.hex !== "string" || !/^[0-9a-f]+$/i.test(tx.hex)) {
		throw new Error(`getrawtransaction gave no hex for ${tx.txid}`);
	}
	return tx.hex.toLowerCase();
}

/**
 * Follows elementsd's mempool: what `GET /v1/mempool` serves. Transactions are fetched once each,
 * with the prevouts of their inputs (from the parent, mined or not: elementsd needs `txindex`), and
 * forgotten when they leave the mempool.
 */
export class MempoolIndex {
	/** Txid → its JSON as served, or null for a transaction of no use to a wallet. */
	private entries = new Map<string, string | null>();
	private body = '{"txs":[],"truncated":false}';
	/** Whether some listed transaction was not fetched at the last rebuild. */
	private incomplete = false;
	/** Names this process's answers, so a version from before a restart never matches. */
	private readonly instance = randomBytes(6).toString("hex");
	private version = 0;
	/** Whether a step has run since the last failure: before that the answer would be stale. */
	ready = false;

	constructor(
		private rpc: ElementsRpcClient,
		private options: MempoolIndexOptions = {},
	) {}

	/** The JSON `GET /v1/mempool` answers with; null until the first step succeeds. */
	json(): string | null {
		return this.ready ? this.body : null;
	}

	/** The answer's entity tag: it changes whenever the answer does. Null until the first step. */
	etag(): string | null {
		return this.ready ? `"${this.instance}-${this.version}"` : null;
	}

	/** Bring the index up to elementsd's mempool; returns how many transactions it fetched. */
	async syncStep(): Promise<number> {
		let mempool: Set<string>;
		try {
			mempool = new Set(await this.rpc.getRawMempool());
		} catch (err) {
			this.ready = false;
			throw err;
		}
		let changed = !this.ready;
		for (const txid of this.entries.keys()) {
			if (!mempool.has(txid)) {
				this.entries.delete(txid);
				changed = true;
			}
		}

		const maxFetch = this.options.maxFetchPerStep ?? 500;
		const parents = new Map<string, ElementsRpcTx>();
		let fetched = 0;
		for (const txid of mempool) {
			if (this.entries.has(txid)) continue;
			if (fetched >= maxFetch) break;
			fetched++;
			try {
				const entry = await this.index(txid, parents);
				this.entries.set(txid, entry ? JSON.stringify(entry) : null);
				changed = true;
			} catch (err) {
				// Mined or evicted since the listing, or a parent unavailable: the next step retries.
				logger.debug(`Mempool: skipped ${txid}: ${String(err)}`);
			}
		}

		// Not every transaction fetched yet: a wallet must not take the list for the whole mempool.
		const incomplete = [...mempool].some((txid) => !this.entries.has(txid));
		if (changed || incomplete !== this.incomplete) this.rebuild(incomplete);
		this.ready = true;
		return fetched;
	}

	private rebuild(incomplete: boolean): void {
		const served: string[] = [];
		const maxTxs = this.options.maxTxs ?? 5000;
		const maxBytes = this.options.maxBytes ?? 8 * 1024 * 1024;
		let bytes = 0;
		let truncated = incomplete;
		for (const entry of this.entries.values()) {
			if (!entry) continue;
			if (served.length >= maxTxs || bytes + entry.length > maxBytes) {
				truncated = true;
				break;
			}
			served.push(entry);
			bytes += entry.length + 1;
		}
		this.body = `{"txs":[${served.join(",")}],"truncated":${truncated}}`;
		this.incomplete = incomplete;
		this.version++;
	}

	private async index(
		txid: string,
		parents: Map<string, ElementsRpcTx>,
	): Promise<MempoolTx | null> {
		const tx = await this.rpc.getRawTransaction(txid);
		for (const vin of tx.vin) {
			if (vin.coinbase !== undefined || vin.is_pegin || !vin.txid || vin.vout === undefined) {
				continue;
			}
			let parent = parents.get(vin.txid);
			if (!parent) {
				parent = await this.rpc.getRawTransaction(vin.txid);
				parents.set(vin.txid, parent);
			}
			const out = parent.vout.find((o) => o.n === vin.vout);
			if (!out) throw new Error(`${txid} spends ${vin.txid}:${vin.vout}, which does not exist`);
			vin.prevout = { scriptPubKey: out.scriptPubKey };
		}
		const indexed = indexTransaction(tx, this.options.policyAsset, "Mempool");
		const outs = tx.vout.flatMap((o): Array<[number, string]> => {
			const spk = o.scriptPubKey.hex.toLowerCase();
			return /^5120[0-9a-f]{64}$/.test(spk) ? [[o.n, spk.slice(4)]] : [];
		});
		if (outs.length === 0 && indexed.spends.length === 0) return null;
		return {
			txid: tx.txid,
			tweak: indexed.tx?.tweak ?? null,
			outs,
			spends: indexed.spends.map(([spentTxid, vout]) => [spentTxid, vout]),
			hex: hexOf(tx),
		};
	}
}
