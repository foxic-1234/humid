import { MissingPrevoutError, type SpTransaction } from "@humid/sp-core";
import { computeTxTweak } from "@humid/sp-core/native";
import { bytesToHex } from "@noble/hashes/utils.js";

import type { ElementsBlock, ElementsRpcTx } from "./elements/types";
import { logger } from "./logger";

/**
 * A transaction that can pay a Silent Payment: its tweak `input_hash · A` (33-byte point, hex) and
 * its Taproot outputs as `[vout, x-only key]`. The wallet derives `S = b_scan · tweak` itself.
 */
export type IndexedTx = { txid: string; tweak: string; outs: Array<[number, string]> };

/**
 * A spend of a Taproot output: `[txid, vout]` of the output, the spending txid and its explicit fee
 * in the policy asset (null when unknown).
 */
export type IndexedSpend = [string, number, string, string | null];

export type IndexedBlock = {
	height: number;
	hash: string;
	prev: string;
	time: number;
	txs: IndexedTx[];
	spends: IndexedSpend[];
};

const TAPROOT_SCRIPT_PUBKEY = /^5120[0-9a-f]{64}$/;

function isCoinbase(tx: ElementsRpcTx): boolean {
	return tx.vin.some((v) => v.coinbase !== undefined);
}

function toSpTransaction(tx: ElementsRpcTx): SpTransaction {
	return {
		txid: tx.txid,
		vin: tx.vin.map((v) => ({
			txid: v.txid ?? "",
			vout: v.vout ?? 0,
			isPegin: Boolean(v.is_pegin),
			prevoutScriptPubKey: v.prevout?.scriptPubKey?.hex,
			scriptsig: v.scriptSig?.hex,
			witness: v.txinwitness,
		})),
		vout: tx.vout.map((o) => ({ outputIndex: o.n, scriptPubKey: o.scriptPubKey.hex })),
	};
}

/** The explicit fee outputs in the policy asset, in satoshis. */
function feeSats(tx: ElementsRpcTx, policyAsset: string | undefined): string | null {
	if (!policyAsset) return null;
	let sats = 0n;
	let found = false;
	for (const o of tx.vout) {
		if (o.scriptPubKey.hex !== "" || o.asset !== policyAsset || typeof o.value !== "number") {
			continue;
		}
		// L-BTC amounts have 8 decimals: the float's decimal form is exact to the satoshi.
		sats += BigInt(Math.round(o.value * 1e8));
		found = true;
	}
	return found ? sats.toString() : null;
}

/**
 * What the server keeps of one transaction: its tweak and Taproot outputs if it can pay a Silent
 * Payment, and its spends of Taproot outputs. `where` names it in errors ("Block 5", "Mempool").
 * Throws if an input lacks its prevout: a tweak must never be served wrong or missing.
 */
export function indexTransaction(
	tx: ElementsRpcTx,
	policyAsset: string | undefined,
	where: string,
): { tx: IndexedTx | null; spends: IndexedSpend[] } {
	const outs: Array<[number, string]> = [];
	for (const o of tx.vout) {
		const spk = o.scriptPubKey.hex.toLowerCase();
		if (TAPROOT_SCRIPT_PUBKEY.test(spk)) outs.push([o.n, spk.slice(4)]);
	}
	let indexed: IndexedTx | null = null;
	if (outs.length > 0) {
		let tweak: Uint8Array | undefined;
		try {
			tweak = computeTxTweak(toSpTransaction(tx))?.tweak;
		} catch (err) {
			if (err instanceof MissingPrevoutError) {
				throw new Error(`${where}: transaction ${tx.txid} lacks a prevout`, { cause: err });
			}
			// A sender cannot build a payment on inputs the tweak cannot be computed from.
			logger.warn(`${where}: no tweak for ${tx.txid}: ${String(err)}`);
		}
		if (tweak) indexed = { txid: tx.txid, tweak: bytesToHex(tweak), outs };
	}

	const spends: IndexedSpend[] = [];
	let fee: string | null | undefined;
	for (const v of tx.vin) {
		if (v.is_pegin || !v.txid || v.vout === undefined) continue;
		const spk = v.prevout?.scriptPubKey?.hex?.toLowerCase();
		if (spk === undefined) {
			throw new Error(`${where}: input of ${tx.txid} lacks its prevout`);
		}
		if (!TAPROOT_SCRIPT_PUBKEY.test(spk)) continue;
		fee ??= feeSats(tx, policyAsset);
		spends.push([v.txid.toLowerCase(), v.vout, tx.txid, fee]);
	}
	return { tx: indexed, spends };
}

/**
 * What the server keeps of a block: the tweak and Taproot outputs of each transaction that can pay
 * a Silent Payment, and every spend of a Taproot output. Throws if an input lacks its prevout: a
 * block must never be served with tweaks missing.
 */
export function indexBlock(block: ElementsBlock, policyAsset?: string): IndexedBlock {
	const txs: IndexedTx[] = [];
	const spends: IndexedSpend[] = [];

	for (const tx of block.tx) {
		if (isCoinbase(tx)) continue;
		const indexed = indexTransaction(tx, policyAsset, `Block ${block.height}`);
		if (indexed.tx) txs.push(indexed.tx);
		spends.push(...indexed.spends);
	}

	return {
		height: block.height,
		hash: block.hash,
		prev: block.previousblockhash ?? "",
		time: block.time,
		txs,
		spends,
	};
}
