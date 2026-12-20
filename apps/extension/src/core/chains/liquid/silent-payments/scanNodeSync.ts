import { parseRawElementsTransaction, type SpTransaction, zeroizeBuffer } from "@humid/sp-core";

import type { LiquidChainRecord } from "../chains/LiquidChainRecord";
import { inBlockAt, inMempool, locateTx, resetChainProofForTesting } from "./chainProof";
import {
	buildExplorerApis,
	fetchOutspend,
	fetchWithRetryAndBackoff,
	pickExplorerApi,
} from "./explorer";
import { adoptSilentPaymentLabels } from "./labels";
import {
	defaultBirthdayHeight,
	explicitFeeSats,
	fetchSpendDetails,
	type RestoredWallet,
	wholeHistoryStart,
} from "./localScanner";
import {
	deleteScanNodeAccount,
	fetchScanNodeEvents,
	fetchScanNodeInfo,
	fetchScanNodeStatus,
	patchScanNodeBirthday,
	registerScanNodeAccount,
	resolveScanNodeAccount,
	type ScanNodeAccount,
	type ScanNodeEvent,
	ScanNodeHttpError,
	type ScanNodeStatusResponse,
} from "./scanNodeClient";
import { resolveScanSource, scanSourceKey } from "./scanSource";
import { finishScanTiming, startScanTiming } from "./scanTimings";
import {
	clearSilentPaymentSpendCheck,
	expireUnconfirmedSilentPaymentSpend,
	forgetSilentPaymentUtxo,
	getSilentPaymentBirthday,
	getSilentPaymentLabels,
	getSilentPaymentNodeCursor,
	getTrackedSilentPaymentUtxos,
	isSilentPaymentStoreUnlocked,
	markSilentPaymentUtxoSpent,
	rollBackSilentPaymentUtxo,
	saveSilentPaymentBirthday,
	saveSilentPaymentNodeCursor,
	saveTrackedSilentPaymentUtxo,
	setSilentPaymentLocalScanProgress,
} from "./store";
import type { SilentPaymentRecipientKeys } from "./types";
import {
	EXPLORER_LAG_SECONDS,
	isTransientVerificationError,
	verifyAndUnblindEvent,
} from "./verifyNodeEvent";

type SyncOptions = {
	chain: LiquidChainRecord;
	recipientKeys: SilentPaymentRecipientKeys;
	/** As for `syncFromExplorer`: where a wallet without a birthday starts. */
	restoredWallet?: RestoredWallet;
	silentPaymentAddress: string;
};

/**
 * Pauses between two questions to a node that is still searching: short at first, so a short search
 * ends on time, then within the node's limit of 60 reads a minute per account.
 */
const POLL_DELAYS_MS = [500, 1_000, 1_500, 2_500];
const POLL_DELAY_MS = 4_000;
/** The node or the explorer did not answer: ask again after a while, a few times. */
const RETRY_DELAY_MS = 15_000;
const MAX_RETRIES = 8;

const syncKey = (options: { chain: LiquidChainRecord; silentPaymentAddress: string }) =>
	`${options.chain.id}_${options.silentPaymentAddress.toLowerCase()}`;

const activeFollows = new Map<string, Promise<"synced" | "stopped">>();
/** The chain each running follow reads its settings from, replaced when they change. */
const followedChains = new Map<string, LiquidChainRecord>();
/** Bumped by a rescan or a deletion: a sync begun earlier must not move the event cursor. */
const generations = new Map<string, number>();

/**
 * When accounts were deleted from a node. A refresh that began before the deletion must not hand the
 * scan key over again, so nothing is registered for a while.
 */
const deletedAt = new Map<string, number>();
const REGISTRATION_PAUSE_MS = 60_000;

/** Test-only: forget running follows. */
export function resetScanNodeSyncForTesting(): void {
	activeFollows.clear();
	followedChains.clear();
	generations.clear();
	deletedAt.clear();
	resetChainProofForTesting();
}

const saveNodeCursor = (
	account: ScanNodeAccount,
	options: Pick<SyncOptions, "chain" | "silentPaymentAddress">,
	seq: number,
) =>
	saveSilentPaymentNodeCursor(options.chain.id, options.silentPaymentAddress, {
		nodeUrl: account.nodeUrl,
		seq,
	});

/** Where the account's payments begin, chosen once as the wallet's own scan does. */
async function resolveBirthday(options: SyncOptions): Promise<number> {
	const { chain, restoredWallet, silentPaymentAddress } = options;
	const stored = await getSilentPaymentBirthday(chain.id, silentPaymentAddress);
	if (stored !== null) return stored;

	const explorerApi = pickExplorerApi(buildExplorerApis(chain));
	const res = await fetchWithRetryAndBackoff(`${explorerApi}/blocks/tip/height`);
	const tipHeight = res.ok ? Number.parseInt(await res.text(), 10) : Number.NaN;
	if (!Number.isSafeInteger(tipHeight)) throw new Error("The block explorer did not answer");
	// The node searches the whole history in minutes.
	const birthday = await defaultBirthdayHeight(
		explorerApi,
		tipHeight,
		restoredWallet,
		wholeHistoryStart(chain),
	);
	await saveSilentPaymentBirthday(chain.id, silentPaymentAddress, birthday);
	return birthday;
}

/** The account on the node: registered if it was not, with the wallet's birthday and labels. */
async function ensureRegistered(
	account: ScanNodeAccount,
	options: SyncOptions,
): Promise<{ missingBelow?: number; status: ScanNodeStatusResponse }> {
	const { chain, recipientKeys, silentPaymentAddress } = options;
	const birthday = await resolveBirthday(options);
	const labels = (await getSilentPaymentLabels(chain.id, silentPaymentAddress)).map((l) => l.index);
	// The node takes no birthday below its first block or above its last one.
	const clamp = async () => {
		const info = await fetchScanNodeInfo(account.nodeUrl);
		if (info.network !== account.network) {
			throw new Error(`The scan node serves ${info.network}, not this network`);
		}
		return Math.max(info.startHeight, Math.min(birthday, info.tipHeight));
	};

	let status: ScanNodeStatusResponse;
	try {
		status = await fetchScanNodeStatus(account);
	} catch (err) {
		if (!(err instanceof ScanNodeHttpError && err.status === 404)) throw err;
		if (Date.now() - (deletedAt.get(syncKey(options)) ?? 0) < REGISTRATION_PAUSE_MS) {
			throw new Error("The account was just deleted from the scan node", { cause: err });
		}
		await registerScanNodeAccount(account, await clamp(), labels);
		// A new account's events are numbered anew, so an old cursor would skip them.
		await saveNodeCursor(account, options, 0);
		status = await fetchScanNodeStatus(account);
	}

	const known = status.labelIndices ?? [];
	const unknownToNode = labels.filter((m) => !known.includes(m));
	const from = birthday < status.birthdayHeight ? await clamp() : status.birthdayHeight;
	if (unknownToNode.length > 0 || from < status.birthdayHeight) {
		// The node searches again from its birthday: it has not looked for these labels, or so early.
		await patchScanNodeBirthday(account, from, [...known, ...labels]);
		status = await fetchScanNodeStatus(account);
	}
	if (known.length > 0) {
		await adoptSilentPaymentLabels({
			chain,
			labelIndices: known,
			recipientKeys,
			silentPaymentAddress,
		});
	}
	return { missingBelow: birthday < from ? from : undefined, status };
}

/**
 * Check one event of the node against the explorer and apply what holds. The node decides nothing
 * by itself: it can only hold events back. Returns false if the explorer gave no answer, so the
 * event has to be asked about again.
 */
async function applyEvent(
	event: ScanNodeEvent,
	options: SyncOptions,
	nodeSendsTxs: boolean,
): Promise<boolean> {
	const { chain, recipientKeys, silentPaymentAddress } = options;
	const explorerApi = pickExplorerApi(buildExplorerApis(chain));
	const discard = (why: string) =>
		console.warn(`[sp-scan-node] Event ${event.seq} (${event.type}) discarded: ${why}`);

	switch (event.type) {
		case "found":
		case "confirmed": {
			// Asking the explorer for it by txid would name the account's payment.
			if (nodeSendsTxs && !event.txHex) {
				discard("the node's elementsd does not know the transaction");
				return true;
			}
			try {
				const utxo = await verifyAndUnblindEvent({
					chain,
					event,
					explorerApi,
					nodeSendsTxs,
					recipientKeys,
					silentPaymentAddress,
				});
				// A failed unblind is stored too, so the matched output is not lost.
				if (utxo) await saveTrackedSilentPaymentUtxo(utxo);
				else discard("the output is not the account's");
			} catch (err) {
				if (isTransientVerificationError(err)) return false;
				throw err;
			}
			return true;
		}
		case "spent": {
			if (event.spentInTxHex && event.spentInTxid) {
				return applySentSpend(event, options, explorerApi, discard);
			}
			if (nodeSendsTxs) {
				discard("the node's elementsd does not know the spending transaction");
				return true;
			}
			// An older node, without the spending transaction: ask the explorer about the output.
			const outspend = await fetchOutspend(explorerApi, event.txid, event.vout);
			if (!outspend) return false;
			if (!outspend.spent) {
				discard("the explorer knows no spend");
				return true;
			}
			const spend = outspend.txid ? await fetchSpendDetails(explorerApi, outspend.txid) : undefined;
			if (!spend) return false;
			await markSilentPaymentUtxoSpent(event.txid, event.vout, outspend.txid, spend);
			return true;
		}
		case "reorged":
			return applyReorg(event, options, explorerApi);
		case "dropped":
			return applyDrop(event, options, explorerApi, discard);
		default:
			return true;
	}
}

/**
 * A `spent` event with its spending transaction: the transaction must be `spentInTxid` and spend
 * the output, and the explorer must list it in the block the event names, or in its mempool for an
 * event without a block. No request names the output or the spend. An unconfirmed spend expires
 * as a wallet scan's does, unless a later event confirms it.
 */
async function applySentSpend(
	event: ScanNodeEvent,
	{ chain }: SyncOptions,
	explorerApi: string,
	discard: (why: string) => void,
): Promise<boolean> {
	let tx: SpTransaction;
	try {
		tx = parseRawElementsTransaction(event.spentInTxHex!.toLowerCase());
	} catch {
		discard("the spending transaction is unparsable");
		return true;
	}
	const spender = event.spentInTxid!.toLowerCase();
	if (tx.txid !== spender) {
		discard("the transaction sent is not the spend it names");
		return true;
	}
	const outpoint = event.txid.toLowerCase();
	if (!tx.vin.some((v) => v.txid.toLowerCase() === outpoint && v.vout === event.vout)) {
		discard("the transaction sent does not spend the output");
		return true;
	}
	const claim =
		event.blockHeight != null && event.blockHash
			? { blockHeight: event.blockHeight, blockHash: event.blockHash }
			: null;
	const location = await locateTx(explorerApi, spender, claim);
	if (location === null) return false;
	if (location === "absent") {
		// The node may see a block before the explorer does.
		if (claim && Date.now() / 1000 - (event.blockTime ?? 0) < EXPLORER_LAG_SECONDS) return false;
		discard("the explorer does not have the spend where the node says");
		return true;
	}
	await markSilentPaymentUtxoSpent(event.txid, event.vout, spender, {
		...(location.confirmed
			? { blockHeight: location.blockHeight, blockTime: location.blockTime, confirmed: true }
			: { confirmed: false }),
		feeSats: explicitFeeSats(tx, chain.settings.policyAsset),
	});
	return true;
}

/** The account's tracked output `txid:vout`, if any. */
async function trackedOutput(
	{ chain, silentPaymentAddress }: SyncOptions,
	txid: string,
	vout: number,
) {
	const owner = silentPaymentAddress.toLowerCase();
	const id = txid.toLowerCase();
	return (await getTrackedSilentPaymentUtxos()).find(
		(u) =>
			u.chainId === chain.id &&
			u.recipientAddress.toLowerCase() === owner &&
			u.txid.toLowerCase() === id &&
			u.outputIndex === vout,
	);
}

/**
 * A `reorged` event: the block of the output, or of its spend, left the chain. What the wallet
 * recorded is checked against the explorer without naming the output: the funding transaction must
 * still be in the explorer's block at the height recorded, and the spend in its block or in the
 * mempool (a reorganized-out spend goes back there). What no longer holds is rolled back; a later
 * event or scan records the new block.
 */
async function applyReorg(
	event: ScanNodeEvent,
	options: SyncOptions,
	explorerApi: string,
): Promise<boolean> {
	const utxo = await trackedOutput(options, event.txid, event.vout);
	if (!utxo) return true;
	let fundingConfirmed = utxo.confirmed === true;
	if (utxo.confirmed && utxo.blockHeight !== undefined) {
		const inBlock = await inBlockAt(explorerApi, utxo.txid, utxo.blockHeight);
		if (inBlock === null) return false;
		fundingConfirmed = inBlock;
	} else if (utxo.confirmed) {
		// A record without its height: back in the mempool proves its block left the chain.
		const pending = await inMempool(explorerApi, utxo.txid);
		if (pending === null) return false;
		fundingConfirmed = !pending;
	}
	let spent = utxo.spent === true;
	if (utxo.spent && utxo.spentInTxid) {
		const inBlock =
			utxo.spentBlockHeight !== undefined
				? await inBlockAt(explorerApi, utxo.spentInTxid, utxo.spentBlockHeight)
				: false;
		if (inBlock === null) return false;
		if (inBlock) spent = true;
		else {
			const pending = await inMempool(explorerApi, utxo.spentInTxid);
			if (pending === null) return false;
			spent = pending;
		}
	}
	await rollBackSilentPaymentUtxo(utxo.txid, utxo.outputIndex, { fundingConfirmed, spent });
	return true;
}

/**
 * A `dropped` event: an unconfirmed payment left the mempool without being mined. It is forgotten
 * if the explorer's mempool does not list it either, asked without naming it.
 */
async function applyDrop(
	event: ScanNodeEvent,
	options: SyncOptions,
	explorerApi: string,
	discard: (why: string) => void,
): Promise<boolean> {
	const utxo = await trackedOutput(options, event.txid, event.vout);
	if (!utxo) return true;
	if (utxo.confirmed) {
		discard("the output is recorded as mined");
		return true;
	}
	const pending = await inMempool(explorerApi, utxo.txid);
	if (pending === null) return false;
	if (pending) discard("the explorer's mempool still has the transaction");
	else await forgetSilentPaymentUtxo(utxo.txid, utxo.outputIndex);
	return true;
}

/** How long an unconfirmed spend hides an output before it counts as unspent again. */
const UNCONFIRMED_SPEND_EXPIRY_MS = 2 * 60 * 60 * 1000;

/** Make outputs whose unconfirmed spend was never mined unspent again, as a wallet scan does. */
async function expireStaleSpends({ chain, silentPaymentAddress }: SyncOptions): Promise<void> {
	const owner = silentPaymentAddress.toLowerCase();
	const before = Date.now() - UNCONFIRMED_SPEND_EXPIRY_MS;
	for (const u of await getTrackedSilentPaymentUtxos()) {
		if (u.chainId !== chain.id || u.recipientAddress.toLowerCase() !== owner) continue;
		if (u.spent && u.spentBlockTime == null && u.spentSeenAt !== undefined) {
			await expireUnconfirmedSilentPaymentSpend(u.txid, u.outputIndex, before);
		}
	}
}

/**
 * Outputs a wallet scan left waiting for a check of their spend (it was cut short by the change to
 * the node) are settled by the explorer. Returns whether it answered for all of them.
 */
async function settleHeldOutputs({ chain, silentPaymentAddress }: SyncOptions): Promise<boolean> {
	const owner = silentPaymentAddress.toLowerCase();
	const explorerApi = pickExplorerApi(buildExplorerApis(chain));
	let settled = true;
	for (const u of await getTrackedSilentPaymentUtxos()) {
		if (!u.spendUnverified || u.spent || u.chainId !== chain.id) continue;
		if (u.recipientAddress.toLowerCase() !== owner) continue;
		const outspend = await fetchOutspend(explorerApi, u.txid, u.outputIndex);
		const spend = outspend?.txid ? await fetchSpendDetails(explorerApi, outspend.txid) : undefined;
		if (outspend && !outspend.spent) await clearSilentPaymentSpendCheck(u.txid, u.outputIndex);
		else if (outspend && spend) {
			await markSilentPaymentUtxoSpent(u.txid, u.outputIndex, outspend.txid, spend);
		} else settled = false;
	}
	return settled;
}

function showProgress(
	{ chain, silentPaymentAddress }: SyncOptions,
	status: ScanNodeStatusResponse,
	missingBelow: number | undefined,
): void {
	const searching = status.state !== "live";
	const total = Math.max(1, status.tipHeight - status.birthdayHeight + 1);
	const done = searching
		? Math.min(total, Math.max(0, status.backfillHeight - status.birthdayHeight))
		: total;
	setSilentPaymentLocalScanProgress(chain.id, silentPaymentAddress, {
		birthdayHeight: status.birthdayHeight,
		chainId: chain.id,
		currentHeight: searching ? status.backfillHeight : status.tipHeight,
		...(searching ? { history: { done, total } } : {}),
		isScanning: searching,
		missingBelow,
		newBlocksLeft: 0,
		percentage: searching ? Math.min(99, Math.floor((done / total) * 100)) : 100,
		state: searching ? "backfilling" : "synced",
		tipHeight: status.tipHeight,
		totalBlocksToScan: searching ? total : 0,
	});
}

/**
 * One exchange with the scan node: register the account if the node does not know it, then pull,
 * check and apply the events past the saved cursor. "waiting": the explorer left an event
 * unanswered, and the next sync takes it up again.
 */
export async function syncFromScanNode(
	options: SyncOptions,
): Promise<"searching" | "synced" | "waiting"> {
	const { chain, silentPaymentAddress } = options;
	const key = syncKey(options);
	const generation = generations.get(key) ?? 0;
	const isCurrent = () => (generations.get(key) ?? 0) === generation;

	const account = resolveScanNodeAccount(chain, options.recipientKeys);
	const { missingBelow, status } = await ensureRegistered(account, options);
	if (!isCurrent()) return "searching";

	let cursor = await getSilentPaymentNodeCursor(chain.id, silentPaymentAddress, account.nodeUrl);
	for (let hasMore = true; hasMore; ) {
		const page = await fetchScanNodeEvents(account, cursor);
		for (const event of page.events) {
			if (!isCurrent()) return "searching";
			if (!(await applyEvent(event, options, page.eventTxs === true))) return "waiting";
			if (!isCurrent()) return "searching";
			cursor = event.seq;
			await saveNodeCursor(account, options, cursor);
		}
		hasMore = page.hasMore && page.events.length > 0;
	}
	if (!isCurrent()) return "searching";

	showProgress(options, status, missingBelow);
	// The status came before the events: if the search had ended then, every event of it is applied.
	if (status.state !== "live") return "searching";
	if (!(await settleHeldOutputs(options))) return "waiting";
	await expireStaleSpends(options);
	await finishScanTiming(chain.id, silentPaymentAddress, "scan-node", status.tipHeight);
	return "synced";
}

/**
 * Sync with the scan node until it has searched every block, the vault locks or the user chooses
 * another scan source. One per account: a later call joins the running one, which takes up the
 * chain settings of the call. The scan key copy it holds is wiped when it ends.
 */
export function followScanNode(
	options: SyncOptions & { delaysMs?: { poll?: number; retry?: number } },
): Promise<"synced" | "stopped"> {
	const { chain, delaysMs = {}, recipientKeys, restoredWallet, silentPaymentAddress } = options;
	const key = syncKey(options);
	followedChains.set(key, chain);
	const existing = activeFollows.get(key);
	if (existing) return existing;

	// Copied before the first await: the caller wipes its own copy right after this returns.
	const localKeys: SilentPaymentRecipientKeys = {
		scanKey: {
			privateKey: new Uint8Array(recipientKeys.scanKey.privateKey),
			publicKey: new Uint8Array(recipientKeys.scanKey.publicKey),
		},
		spendKey: {
			privateKey: new Uint8Array(0),
			publicKey: new Uint8Array(recipientKeys.spendKey.publicKey),
		},
	};

	const follow = (async (): Promise<"synced" | "stopped"> => {
		try {
			let failures = 0;
			for (let polls = 0; await isSilentPaymentStoreUnlocked(); polls++) {
				const current = followedChains.get(key) ?? chain;
				const source = resolveScanSource(current.settings);
				if (source.mode !== "scan-node") return "stopped";
				let outcome: Awaited<ReturnType<typeof syncFromScanNode>>;
				try {
					outcome = await syncFromScanNode({
						chain: current,
						recipientKeys: localKeys,
						restoredWallet,
						silentPaymentAddress,
					});
				} catch (err) {
					outcome = "waiting";
					const latest = followedChains.get(key) ?? chain;
					// Another source took over meanwhile: its own progress is on the card.
					if (scanSourceKey(resolveScanSource(latest.settings)) === scanSourceKey(source)) {
						setSilentPaymentLocalScanProgress(chain.id, silentPaymentAddress, {
							chainId: chain.id,
							currentHeight: 0,
							errorMessage: describeNodeError(err),
							isScanning: false,
							percentage: 0,
							state: "error",
							tipHeight: 0,
							totalBlocksToScan: 0,
						});
					}
				}
				if (outcome === "synced") return "synced";
				if (outcome === "waiting") {
					// The next portfolio refresh takes it up again.
					if (++failures > MAX_RETRIES) return "stopped";
				} else {
					failures = 0;
				}
				const delay =
					outcome === "waiting"
						? (delaysMs.retry ?? RETRY_DELAY_MS)
						: (delaysMs.poll ?? POLL_DELAYS_MS[polls] ?? POLL_DELAY_MS);
				await new Promise((resolve) => setTimeout(resolve, delay));
			}
			return "stopped";
		} finally {
			zeroizeBuffer(localKeys.scanKey.privateKey);
			activeFollows.delete(key);
			followedChains.delete(key);
		}
	})();
	activeFollows.set(key, follow);
	return follow;
}

/** The user chose another scan source: a running follow ends before its next exchange. */
export function retargetScanNodeFollow(
	chain: LiquidChainRecord,
	silentPaymentAddress: string,
): void {
	const key = syncKey({ chain, silentPaymentAddress });
	if (followedChains.has(key)) followedChains.set(key, chain);
}

function describeNodeError(err: unknown): string {
	if (err instanceof ScanNodeHttpError) return err.message;
	if (err instanceof TypeError) return "The scan node is unreachable; it is asked again shortly.";
	const name = (err as { name?: string } | null)?.name;
	if (name === "AbortError" || name === "TimeoutError") {
		return "The scan node did not answer in time; it is asked again shortly.";
	}
	return err instanceof Error ? err.message : "The scan node failed";
}

/**
 * Rescan from `birthdayHeight`: the node searches again from there, and every event it has is
 * fetched and checked anew.
 */
export async function rescanFromScanNode(
	options: SyncOptions & { birthdayHeight: number },
): Promise<void> {
	const { birthdayHeight, chain, silentPaymentAddress } = options;
	const account = resolveScanNodeAccount(chain, options.recipientKeys);
	const labels = (await getSilentPaymentLabels(chain.id, silentPaymentAddress)).map((l) => l.index);
	// The clock starts with the request: registering is part of what a scan by the node takes.
	await startScanTiming(chain.id, silentPaymentAddress, "scan-node", birthdayHeight);
	try {
		await patchScanNodeBirthday(account, birthdayHeight);
	} catch (err) {
		if (!(err instanceof ScanNodeHttpError && err.status === 404)) throw err;
		deletedAt.delete(syncKey(options));
		await registerScanNodeAccount(account, birthdayHeight, labels);
	}
	const key = syncKey(options);
	generations.set(key, (generations.get(key) ?? 0) + 1);
	// Kept only once the node accepted it: it is the birthday a later registration sends.
	await saveSilentPaymentBirthday(chain.id, silentPaymentAddress, birthdayHeight);
	await saveNodeCursor(account, options, 0);
	setSilentPaymentLocalScanProgress(chain.id, silentPaymentAddress, null);
}

/** Delete the account, its scan key and everything found for it from the node. */
export async function deleteFromScanNode(
	options: Pick<SyncOptions, "chain" | "recipientKeys" | "silentPaymentAddress">,
): Promise<void> {
	const account = resolveScanNodeAccount(options.chain, options.recipientKeys);
	const key = syncKey(options);
	generations.set(key, (generations.get(key) ?? 0) + 1);
	deletedAt.set(key, Date.now());
	try {
		await deleteScanNodeAccount(account);
	} catch (err) {
		// The node does not have the account: nothing is left to delete.
		if (!(err instanceof ScanNodeHttpError && err.status === 404)) throw err;
	}
	await saveNodeCursor(account, options, 0);
}
