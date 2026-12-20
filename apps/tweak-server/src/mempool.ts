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
	/** Txid → what is served, or null for a transaction of no use to a wallet. */
	private entries = new Map<string, MempoolTx | null>();
	private body = '{"txs":[],"truncated":false}';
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

	/** Bring the index up to elementsd's mempool; returns how many transactions it fetched. */
	async syncStep(): Promise<number> {
		let mempool: Set<string>;
		try {
			mempool = new Set(await this.rpc.getRawMempool());
		} catch (err) {
			this.ready = false;
			throw err;
		}
		for (const txid of this.entries.keys()) {
			if (!mempool.has(txid)) this.entries.delete(txid);
		}

		const maxFetch = this.options.maxFetchPerStep ?? 500;
		const parents = new Map<string, ElementsRpcTx>();
		let fetched = 0;
		for (const txid of mempool) {
			if (this.entries.has(txid)) continue;
			if (fetched >= maxFetch) break;
			fetched++;
			try {
				this.entries.set(txid, await this.index(txid, parents));
			} catch (err) {
				// Mined or evicted since the listing, or a parent unavailable: the next step retries.
				logger.debug(`Mempool: skipped ${txid}: ${String(err)}`);
			}
		}

		const served: MempoolTx[] = [];
		const max = this.options.maxTxs ?? 5000;
		let truncated = false;
		for (const entry of this.entries.values()) {
			if (!entry) continue;
			if (served.length >= max) {
				truncated = true;
				break;
			}
			served.push(entry);
		}
		// Not every transaction fetched yet: a wallet must not take the list for the whole mempool.
		truncated ||= [...mempool].some((txid) => !this.entries.has(txid));
		this.body = JSON.stringify({ txs: served, truncated });
		this.ready = true;
		return fetched;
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
