import {
	computeTxTweak,
	deriveBlindingKey,
	encodeTaprootAddress,
	matchTxForRecipient,
	MissingPrevoutError,
	parseRawElementsTransaction,
	precomputeLabelPoints,
	type SpTransaction,
	type TxTweakResult,
	zeroizeBuffer,
} from "@humid/sp-core";
import { numberToBytesBE } from "@noble/curves/utils.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import type { LiquidChainRecord } from "../chains/LiquidChainRecord";
import { locateTx, type TxLocation } from "./chainProof";
import { fetchTxHex, fetchTxStatus, resolveMissingPrevouts } from "./explorer";
import { SP_CHANGE_LABEL_INDICES } from "./labelLimits";
import type { ScanNodeEvent } from "./scanNodeClient";
import type { TrackedSilentPaymentUtxo } from "./store";
import type { SilentPaymentRecipientKeys } from "./types";
import { type UnblindedOutput, unblindConfidentialOutput } from "./unblind";

/** How far behind the node's blocks the explorer may be before a transaction counts as unknown. */
export const EXPLORER_LAG_SECONDS = 60 * 60;

/**
 * Error indicating that local verification could not be completed due to a temporary condition
 * (such as network failure or missing prevout requiring network lookup), and therefore the event
 * should not be permanently discarded or cursor advanced.
 */
export class TransientVerificationError extends Error {
	public readonly cause?: unknown;

	constructor(message: string, cause?: unknown) {
		super(message);
		this.name = "TransientVerificationError";
		this.cause = cause;
		Object.setPrototypeOf(this, TransientVerificationError.prototype);
	}
}

const TRANSIENT_ERROR_NAMES = new Set([
	"TransientVerificationError",
	"MissingPrevoutError",
	"AbortError",
	"TimeoutError",
]);

/**
 * Distinguishes transient / retryable errors from permanent verification failures (P_k
 * mismatch, malformed transaction, invalid event format) by error type only. Explorer failures
 * reach here already wrapped in TransientVerificationError. Matching message text would turn a
 * permanent error that happens to say "timeout" or "abort" into one that halts sync forever.
 */
export function isTransientVerificationError(err: unknown): boolean {
	if (err instanceof TransientVerificationError || err instanceof MissingPrevoutError) {
		return true;
	}
	const name = (err as { name?: unknown } | null | undefined)?.name;
	return typeof name === "string" && TRANSIENT_ERROR_NAMES.has(name);
}

/**
 * The event's own transaction, checked to be `txid` and located on the explorer without naming
 * it; null (logged) when it is not there.
 */
async function fromEventTx(
	event: ScanNodeEvent,
	explorerApi: string,
): Promise<{ rawTxHex: string; location: TxLocation } | null> {
	const rawTxHex = event.txHex!.toLowerCase();
	let txid: string | undefined;
	try {
		txid = parseRawElementsTransaction(rawTxHex).txid;
	} catch {
		txid = undefined;
	}
	if (txid !== event.txid.toLowerCase()) {
		console.warn(`[sp-verify] Event ${event.seq} sent a transaction that is not ${event.txid}`);
		return null;
	}
	const claim =
		event.blockHeight != null && event.blockHash
			? { blockHeight: event.blockHeight, blockHash: event.blockHash }
			: null;
	const location = await locateTx(explorerApi, txid, claim);
	if (location === null) {
		throw new TransientVerificationError(
			`[sp-verify] Explorer gave no answer for event ${event.seq}`,
		);
	}
	if (location === "absent") {
		// The node may see a new block before the explorer does: ask again until it must have it.
		if (claim && Date.now() / 1000 - (event.blockTime ?? 0) < EXPLORER_LAG_SECONDS) {
			throw new TransientVerificationError(
				`[sp-verify] Explorer does not have the block of transaction ${event.txid} yet`,
			);
		}
		// Forged, mined since (a `confirmed` event follows), or not in the explorer's mempool yet.
		console.warn(
			`[sp-verify] Transaction ${event.txid} of event ${event.seq} is not where the explorer looked`,
		);
		return null;
	}
	return { rawTxHex, location };
}

/** The transaction and its status from the explorer by txid, for an event without the transaction. */
async function fromExplorerTx(
	event: ScanNodeEvent,
	explorerApi: string,
): Promise<{ rawTxHex: string; location: TxLocation } | null> {
	const fetched = await fetchTxHex(explorerApi, event.txid);
	if (!fetched) {
		throw new TransientVerificationError(
			`[sp-verify] Explorer gave no answer for transaction ${event.txid}`,
		);
	}
	if ("notFound" in fetched) {
		// The node may see a new block before the explorer does: ask again until it must have it.
		if (
			event.blockHeight != null &&
			Date.now() / 1000 - (event.blockTime ?? 0) < EXPLORER_LAG_SECONDS
		) {
			throw new TransientVerificationError(
				`[sp-verify] Explorer does not have the block of transaction ${event.txid} yet`,
			);
		}
		// Forged, or not yet in the explorer's mempool. A real payment is delivered again as a
		// `confirmed` event once mined, so dropping this one loses nothing.
		console.warn(
			`[sp-verify] Transaction ${event.txid} of event ${event.seq} is unknown to the explorer`,
		);
		return null;
	}
	const rawTxHex = fetched.hex;
	const txid = parseRawElementsTransaction(rawTxHex).txid;
	if (txid !== event.txid.toLowerCase()) {
		console.warn(
			`[sp-verify] Explorer returned transaction ${txid} for txid ${event.txid} of event ${event.seq}`,
		);
		return null;
	}
	const status = await fetchTxStatus(explorerApi, txid);
	if (!status) {
		throw new TransientVerificationError(
			`[sp-verify] Explorer gave no status for transaction ${txid}`,
		);
	}
	if (!status.confirmed || status.block_height === undefined) {
		return { rawTxHex, location: { confirmed: false } };
	}
	return {
		rawTxHex,
		location: {
			blockHash: "",
			blockHeight: status.block_height,
			blockTime: status.block_time ?? null,
			confirmed: true,
		},
	};
}

/**
 * Check an event of the scan node before anything of it is stored.
 *
 * The node holds b_scan, so it can build a transaction that passes the P_k check without any
 * input keys. The event is therefore only a hint `txid:vout`, checked against the explorer:
 * - with the transaction sent along (`txHex`), its computed txid must be `txid`, and the explorer
 *   must list it in the block the event names, or in its mempool for an event without a block.
 *   Neither request names the transaction (`locateTx`);
 * - without it (an older node), the transaction and its status come from the explorer by txid.
 * The output is then re-verified against b_scan and unblinded locally via LWK. A node that sends
 * transactions (`nodeSendsTxs`) sends every parent elementsd knows: a missing prevout is then not
 * asked of the explorer, which would name the payment's parent, and the event is discarded.
 */
export async function verifyAndUnblindEvent({
	chain,
	event,
	explorerApi,
	nodeSendsTxs = false,
	recipientKeys,
	silentPaymentAddress,
}: {
	chain: LiquidChainRecord;
	event: ScanNodeEvent;
	explorerApi: string;
	nodeSendsTxs?: boolean;
	recipientKeys: SilentPaymentRecipientKeys;
	silentPaymentAddress: string;
}): Promise<TrackedSilentPaymentUtxo | null> {
	if (!/^[0-9a-f]{64}$/i.test(event.txid)) {
		console.warn(`[sp-verify] Event ${event.seq} has a malformed txid`);
		return null;
	}

	try {
		const located = event.txHex
			? await fromEventTx(event, explorerApi)
			: await fromExplorerTx(event, explorerApi);
		if (!located) return null;
		const { rawTxHex, location } = located;
		const spTx = parseRawElementsTransaction(rawTxHex);

		// Parents supplied by the node are safe hints: each is keyed by its own computed txid, so a
		// prevout script is used only when sha256d(prevTxHex) equals the input's txid.
		const parentMap = new Map<string, SpTransaction>();
		for (const pHex of event.prevTxHexes ?? []) {
			try {
				const parentTx = parseRawElementsTransaction(pHex);
				if (parentTx.txid) {
					parentMap.set(parentTx.txid.toLowerCase(), parentTx);
				}
			} catch {
				// Ignore invalid parent hex
			}
		}
		for (const vin of spTx.vin) {
			const prevout = parentMap.get(vin.txid.toLowerCase())?.vout?.[vin.vout];
			if (prevout) {
				vin.prevoutScriptPubKey = prevout.scriptPubKey;
			}
		}

		// Resolve missing prevouts via Esplora if any inputs still lack prevoutScriptPubKey
		if (!nodeSendsTxs) {
			try {
				await resolveMissingPrevouts(spTx.vin, explorerApi);
			} catch (err) {
				throw new TransientVerificationError(
					`[sp-verify] Failed to resolve missing prevouts via explorer: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}

		// Calculate transaction tweak locally
		let tweakResult: TxTweakResult | null = null;
		try {
			tweakResult = computeTxTweak(spTx);
		} catch (err) {
			if (!nodeSendsTxs && isTransientVerificationError(err)) {
				throw new TransientVerificationError(
					`[sp-verify] Missing prevouts required to compute transaction tweak: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
			console.warn(
				`[sp-verify] Fatal error computing transaction tweak for event ${event.seq} (${event.txid}):`,
				err,
			);
			return null;
		}

		if (!tweakResult) {
			return null;
		}

		// Match for recipient keys locally, with the change label and the label the node reports. Any
		// label is safe to take from it: a match proves the output pays B_spend + ℓ_m·G, which this
		// wallet can spend, and the explorer has proved the transaction exists.
		const labelIndices = [...SP_CHANGE_LABEL_INDICES];
		if (
			typeof event.labelIndex === "number" &&
			Number.isInteger(event.labelIndex) &&
			event.labelIndex >= 0 &&
			event.labelIndex <= 0x7fffffff &&
			!labelIndices.includes(event.labelIndex)
		) {
			labelIndices.push(event.labelIndex);
		}
		const matches = matchTxForRecipient(
			spTx,
			tweakResult.tweak,
			recipientKeys.scanKey.privateKey,
			recipientKeys.spendKey.publicKey,
			precomputeLabelPoints(recipientKeys.scanKey.privateKey, labelIndices),
		);

		// Verify that the output index claimed by the node exists in local matches
		const match = matches.find((m) => m.outputIndex === event.vout);
		if (!match) {
			return null;
		}

		const stealthAddress = encodeTaprootAddress(match.targetXOnly, chain.settings.network);

		// Derive bk_k from shared secret S and match index k
		const { bk } = deriveBlindingKey(match.S, match.k);
		const bkBytes = numberToBytesBE(bk, 32);
		const blindingKeyHex = bytesToHex(bkBytes);

		let unblinded: UnblindedOutput | null;
		try {
			unblinded = await unblindConfidentialOutput(rawTxHex, event.vout, bkBytes);
		} finally {
			zeroizeBuffer(bkBytes);
		}

		// Confirmation comes from the explorer, not from the node's claim.
		const { confirmed } = location;
		const blockTime =
			location.confirmed && location.blockTime !== null && location.blockTime > 0
				? location.blockTime
				: null;

		return {
			address: stealthAddress,
			amountSats: unblinded?.amountSats ?? "0",
			assetBlindingFactorHex: unblinded?.assetBlindingFactorHex,
			blindingKeyHex,
			// With its height, a wallet scan that takes over can undo the payment in a reorg.
			blockHeight: location.confirmed ? location.blockHeight : undefined,
			blockTime,
			chainId: chain.id,
			confirmed,
			createdAt: Date.now(),
			labelIndex: match.labelIndex,
			labelTweakHex:
				match.labelTweak !== undefined
					? bytesToHex(numberToBytesBE(match.labelTweak, 32))
					: undefined,
			outputIndex: event.vout,
			rawAssetId: unblinded?.rawAssetId ?? "",
			recipientAddress: silentPaymentAddress,
			scriptPubKeyHex: match.scriptPubKeyHex,
			scriptType: "p2tr",
			spent: false,
			tweakHex: bytesToHex(numberToBytesBE(match.tk, 32)),
			txid: event.txid.toLowerCase(),
			unblindFailed: !unblinded,
			valueBlindingFactorHex: unblinded?.valueBlindingFactorHex,
		};
	} catch (err) {
		if (isTransientVerificationError(err)) {
			throw err;
		}
		console.warn(
			`[sp-verify] Permanent verification failure / invalid format for event ${event.seq} (${event.txid}:${event.vout}):`,
			err,
		);
		return null;
	}
}
