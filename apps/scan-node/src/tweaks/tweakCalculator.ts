import {
	MissingPrevoutError,
	parseRawElementsTransaction,
	type SpTransaction,
} from "@humid/sp-core";
import { computeTxTweak } from "@humid/sp-core/native";
import { bytesToHex } from "@noble/hashes/utils.js";

import type { TxTweakRecord } from "../db/types";
import type { ElementsRpcClient } from "../elements/rpcClient";
import type { ElementsBlock, ElementsRpcTx } from "../elements/types";
import { logger } from "../logger/sanitizedLogger";

/**
 * Convert an Elements RPC transaction into SpTransaction structure
 * preserving prevout scripts and witness for accurate tweak calculation.
 */
export function elementsTxToSpTransaction(tx: ElementsRpcTx): SpTransaction {
	return {
		txid: tx.txid,
		vin: (tx.vin || []).map((v) => ({
			txid: v.txid,
			vout: v.vout,
			prevoutScriptPubKey: v.prevout?.scriptPubKey?.hex,
			prevoutScriptPubKeyType: v.prevout?.scriptPubKey?.type,
			scriptsig: v.scriptSig?.hex,
			witness: v.txinwitness,
			isCoinbase: v.coinbase !== undefined || Boolean(v.is_coinbase),
			isPegin: Boolean(v.is_pegin),
		})),
		vout: (tx.vout || []).map((v) => ({
			outputIndex: v.n,
			scriptPubKey: v.scriptPubKey.hex,
			value: v.value,
			asset: v.asset,
		})),
	};
}

/**
 * Resolve missing prevouts on an Elements RPC transaction via elementsd RPC.
 * Necessary for mempool transactions where getrawtransaction(txid, true) does not populate vin.prevout in Elements 23.x.
 */
export async function resolveTxPrevouts(
	tx: ElementsRpcTx,
	rpcClient: ElementsRpcClient,
	parentCache?: Map<string, ElementsRpcTx | string>,
): Promise<void> {
	if (!tx.vin || tx.vin.length === 0) return;

	for (const vin of tx.vin) {
		if (vin.coinbase !== undefined || vin.is_coinbase || vin.is_pegin) continue;
		if (vin.prevout?.scriptPubKey?.hex) continue;
		if (!vin.txid) continue;

		let parentTx = parentCache?.get(vin.txid);
		if (!parentTx) {
			try {
				parentTx = await rpcClient.getRawTransaction(vin.txid, true);
				if (parentCache && parentTx) {
					parentCache.set(vin.txid, parentTx);
				}
			} catch {
				continue;
			}
		}

		if (typeof parentTx === "object" && parentTx !== null && Array.isArray(parentTx.vout)) {
			const parentVout = parentTx.vout.find((o) => o.n === vin.vout) ?? parentTx.vout[vin.vout];
			if (parentVout && parentVout.scriptPubKey) {
				vin.prevout = {
					asset: parentVout.asset,
					value: parentVout.value,
					scriptPubKey: {
						asm: parentVout.scriptPubKey.asm,
						hex: parentVout.scriptPubKey.hex,
						type: parentVout.scriptPubKey.type,
						address: parentVout.scriptPubKey.address,
					},
				};
			}
		} else if (typeof parentTx === "string") {
			try {
				const parsed = parseRawElementsTransaction(parentTx);
				const parentOut =
					parsed.vout?.find((o) => o.outputIndex === vin.vout) ?? parsed.vout?.[vin.vout];
				if (parentOut && parentOut.scriptPubKey) {
					const spkHex =
						typeof parentOut.scriptPubKey === "string"
							? parentOut.scriptPubKey
							: bytesToHex(parentOut.scriptPubKey);
					vin.prevout = {
						asset: parentOut.asset,
						value:
							typeof parentOut.value === "bigint" || typeof parentOut.value === "number"
								? Number(parentOut.value)
								: undefined,
						scriptPubKey: {
							hex: spkHex,
						},
					};
				}
			} catch {
				// Ignore parse error
			}
		}
	}
}

/**
 * Compute tweak for a single transaction.
 * Returns TxTweakRecord if the transaction has P2TR outputs and eligible inputs, or null.
 */
export function computeTransactionTweak(
	tx: ElementsRpcTx | string,
	blockHeight: number,
): TxTweakRecord | null {
	if (typeof tx === "string") {
		const parsedTx = parseRawElementsTransaction(tx);
		const tweakResult = computeTxTweak(parsedTx);
		if (!tweakResult) return null;
		return {
			txid: parsedTx.txid ?? "",
			blockHeight,
			tweak: bytesToHex(tweakResult.tweak),
			outpointL: bytesToHex(tweakResult.outpointL),
		};
	}

	// Fast filter: check if any output is Taproot
	const hasP2tr =
		tx.vout &&
		tx.vout.some((out) => {
			const spk = out.scriptPubKey?.hex?.toLowerCase() || "";
			return out.scriptPubKey?.type === "v1_p2tr" || (spk.length === 68 && spk.startsWith("5120"));
		});

	if (!hasP2tr) {
		return null;
	}

	// Prefer JSON structure with prevout for correct Taproot input handling
	const spTx = elementsTxToSpTransaction(tx);
	const tweakResult = computeTxTweak(spTx);
	if (!tweakResult) {
		return null;
	}

	return {
		txid: tx.txid,
		blockHeight,
		tweak: bytesToHex(tweakResult.tweak),
		outpointL: bytesToHex(tweakResult.outpointL),
		outs: tx.vout.flatMap((out): Array<[number, string]> => {
			const spk = out.scriptPubKey?.hex?.toLowerCase() ?? "";
			return /^5120[0-9a-f]{64}$/.test(spk) ? [[out.n, spk.slice(4)]] : [];
		}),
	};
}

/**
 * Compute tweaks for all candidate transactions in an Elements block.
 */
export function computeBlockTweaks(block: ElementsBlock): TxTweakRecord[] {
	const tweakRecords: TxTweakRecord[] = [];

	for (const tx of block.tx) {
		if (typeof tx === "object" && tx !== null) {
			try {
				const record = computeTransactionTweak(tx, block.height);
				if (record) {
					tweakRecords.push(record);
				}
			} catch (err) {
				// Missing prevouts in a block is a fatal error.
				// A block must never be marked ingested with missing or partial tweaks!
				if (err instanceof MissingPrevoutError) {
					logger.error(`Fatal: missing prevouts in block ${block.height} tx ${tx.txid}`, err);
					throw err;
				}
				// A single unparsable tx must never halt chain ingestion.
				logger.error(`Tweak computation failed for ${tx.txid}`, err);
			}
		}
	}

	return tweakRecords;
}
