import type { TxTweakRecord } from "../db/types";
import type { ElementsRpcTx } from "../elements/types";
import { computeTransactionTweak } from "./tweakCalculator";

export interface MempoolTweakEntry {
	record: TxTweakRecord;
	addedAt: number;
}

export class MempoolTweakCache {
	private mempoolTweaks = new Map<string, MempoolTweakEntry>();

	/**
	 * Compute and cache tweak for an unconfirmed mempool transaction.
	 */
	addMempoolTx(tx: ElementsRpcTx, mempoolPseudoHeight = -1): TxTweakRecord | null {
		const record = computeTransactionTweak(tx, mempoolPseudoHeight);
		if (record) {
			this.mempoolTweaks.set(record.txid, {
				record,
				addedAt: Date.now(),
			});
			return record;
		}
		return null;
	}

	getMempoolTweak(txid: string): TxTweakRecord | null {
		return this.mempoolTweaks.get(txid)?.record ?? null;
	}

	has(txid: string): boolean {
		return this.mempoolTweaks.has(txid);
	}

	removeMempoolTx(txid: string): void {
		this.mempoolTweaks.delete(txid);
	}

	/**
	 * When a transaction is confirmed in a block, promote it from mempool cache
	 * with its confirmed block height.
	 */
	promoteMempoolTx(txid: string, blockHeight: number): TxTweakRecord | null {
		const entry = this.mempoolTweaks.get(txid);
		if (!entry) return null;

		this.mempoolTweaks.delete(txid);
		return {
			...entry.record,
			blockHeight,
		};
	}

	size(): number {
		return this.mempoolTweaks.size;
	}

	getAll(): TxTweakRecord[] {
		return Array.from(this.mempoolTweaks.values()).map((e) => e.record);
	}

	pruneOlderThan(maxAgeMs: number): number {
		const now = Date.now();
		let pruned = 0;
		for (const [txid, entry] of this.mempoolTweaks.entries()) {
			if (now - entry.addedAt > maxAgeMs) {
				this.mempoolTweaks.delete(txid);
				pruned++;
			}
		}
		return pruned;
	}

	clear(): void {
		this.mempoolTweaks.clear();
	}
}

export const mempoolTweakCache = new MempoolTweakCache();
