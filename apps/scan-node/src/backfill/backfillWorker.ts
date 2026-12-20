import { K_MAX, precomputeLabelPoints } from "@humid/sp-core";
import { matchTxForRecipient } from "@humid/sp-core/native";
import { hexToBytes } from "@noble/hashes/utils.js";

import { decryptAccountScanPriv, type KmsProvider } from "../accounts/kms";
import type { DatabaseAdapter, OutputRecord } from "../db/types";
import type { ElementsRpcClient } from "../elements/rpcClient";
import type { ElementsRpcTx } from "../elements/types";
import { logger } from "../logger/sanitizedLogger";
import { elementsTxToSpTransaction } from "../tweaks/tweakCalculator";

export interface BackfillWorkerOptions {
	blockBatchSize?: number;
	accountsBatchSize?: number;
	pollIntervalMs?: number;
}

export class BackfillWorker {
	private db: DatabaseAdapter;
	private kms: KmsProvider;
	private rpcClient: ElementsRpcClient;
	private blockBatchSize: number;
	private accountsBatchSize: number;
	private pollIntervalMs: number;
	private isRunning = false;
	private timerId: any = null;

	// In-memory raw tx cache to avoid re-fetching the same tx across multiple backfilling accounts
	private rawTxCache: Map<string, ElementsRpcTx> = new Map();
	private readonly maxCacheSize = 1000;

	constructor(
		db: DatabaseAdapter,
		kms: KmsProvider,
		rpcClient: ElementsRpcClient,
		options: BackfillWorkerOptions = {},
	) {
		this.db = db;
		this.kms = kms;
		this.rpcClient = rpcClient;
		this.blockBatchSize = options.blockBatchSize ?? 100;
		this.accountsBatchSize = options.accountsBatchSize ?? 20;
		this.pollIntervalMs = options.pollIntervalMs ?? 3000;
	}

	private async getTransaction(txid: string, blockHeight?: number): Promise<ElementsRpcTx | null> {
		const cached = this.rawTxCache.get(txid);
		if (cached) return cached;

		try {
			const tx = await this.rpcClient.getRawTransaction(txid, true);
			if (typeof tx === "object" && tx !== null) {
				if (this.rawTxCache.size >= this.maxCacheSize) {
					// Drop oldest entries
					const firstKey = this.rawTxCache.keys().next().value;
					if (firstKey) this.rawTxCache.delete(firstKey);
				}
				this.rawTxCache.set(txid, tx as ElementsRpcTx);
				return tx as ElementsRpcTx;
			}
		} catch (err) {
			logger.debug(`Backfill worker failed to fetch tx ${txid} via getRawTransaction`, err);
		}

		// Fallback: fetch tx from block when txindex is disabled
		if (blockHeight !== undefined) {
			try {
				const blockHash = await this.rpcClient.getBlockHash(blockHeight);
				const block = await this.rpcClient.getBlock(blockHash, 3);
				for (const btx of block.tx) {
					if (typeof btx === "object" && btx !== null && btx.txid === txid) {
						if (this.rawTxCache.size >= this.maxCacheSize) {
							const firstKey = this.rawTxCache.keys().next().value;
							if (firstKey) this.rawTxCache.delete(firstKey);
						}
						this.rawTxCache.set(txid, btx as ElementsRpcTx);
						return btx as ElementsRpcTx;
					}
				}
			} catch (blockErr) {
				logger.debug(
					`Backfill worker failed to fetch tx ${txid} from block ${blockHeight}`,
					blockErr,
				);
			}
		}

		return null;
	}

	/**
	 * Run a single step of the backfill process.
	 * Returns the number of accounts processed.
	 */
	async processBackfillStep(): Promise<number> {
		const tip = this.db.getTipBlock();
		if (!tip) return 0;

		const tipHeight = tip.height;
		const candidates = this.db.getBackfillCandidates(tipHeight, this.accountsBatchSize);
		if (candidates.length === 0) {
			return 0;
		}

		let accountsProcessed = 0;
		// One account's failure must not hold up the others; it is thrown once they had their turn.
		let failure: { error: unknown } | undefined;

		for (const account of candidates) {
			const fromHeight = account.backfillHeight;
			const toHeight = Math.min(fromHeight + this.blockBatchSize - 1, tipHeight);

			if (fromHeight > toHeight) {
				continue;
			}

			// 1. Fetch precomputed tweaks in the height range
			const tweaks = this.db.getTweaksByHeightRange(fromHeight, toHeight);

			if (tweaks.length > 0) {
				// Decrypt account keys
				let b_scan: Uint8Array;
				let B_spend: Uint8Array;
				try {
					b_scan = await decryptAccountScanPriv(
						account.scanPrivEnc,
						account.dekId,
						this.kms,
						account.accountId,
					);
					B_spend = hexToBytes(account.spendPubkey);
				} catch (err) {
					logger.error(`Backfill: failed to decrypt keys for account ${account.accountId}`, err);
					continue;
				}

				try {
					// [ℓ_m]G once for the batch, not once per transaction.
					const labelMap = precomputeLabelPoints(b_scan, account.labelIndices);
					for (const tw of tweaks) {
						// The stored outputs tell whether the transaction pays the account: only one
						// that does (about none of them) costs an RPC call.
						if (
							tw.outs &&
							matchTxForRecipient(
								{
									txid: tw.txid,
									vin: [],
									vout: tw.outs.map(([outputIndex, xOnly]) => ({
										outputIndex,
										scriptPubKey: `5120${xOnly}`,
									})),
								},
								hexToBytes(tw.tweak),
								b_scan,
								B_spend,
								labelMap,
								K_MAX,
							).length === 0
						) {
							continue;
						}
						const tx = await this.getTransaction(tw.txid, tw.blockHeight);
						if (!tx) {
							// Never advance backfillHeight past a tx we could not inspect.
							throw new Error(`Backfill aborted: tx ${tw.txid} unavailable (txindex required?)`);
						}

						const tweakBytes = hexToBytes(tw.tweak);
						const spTx = tx.hex ? tx.hex : elementsTxToSpTransaction(tx);

						const matches = matchTxForRecipient(spTx, tweakBytes, b_scan, B_spend, labelMap, K_MAX);

						for (const match of matches) {
							const existing = this.db.findOutput(account.accountId, tx.txid, match.outputIndex);
							if (!existing) {
								const blockRec = this.db.getBlockByHeight(tw.blockHeight);

								// Spend tracking during backfill.
								// Check whether output is unspent or has already been spent historically.
								const txOut = await this.rpcClient.getTxOut(tx.txid, match.outputIndex, false);
								const isSpent = txOut === null;
								const spentInTxid = isSpent ? "unknown" : null;

								const newOutput: OutputRecord = {
									accountId: account.accountId,
									txid: tx.txid,
									vout: match.outputIndex,
									k: match.k,
									labelIndex: match.labelIndex ?? null,
									blockHeight: tw.blockHeight,
									blockHash: blockRec?.hash ?? null,
									spentInTxid,
								};
								this.db.upsertOutput(newOutput);

								const blockTime = blockRec?.timestamp ?? null;

								this.db.insertEvents([
									{
										accountId: account.accountId,
										type: "found",
										txid: tx.txid,
										vout: match.outputIndex,
										k: match.k,
										labelIndex: match.labelIndex ?? null,
										blockHeight: tw.blockHeight,
										blockHash: blockRec?.hash ?? null,
										blockTime,
										spentInTxid: null,
										createdAt: new Date().toISOString(),
									},
								]);

								if (isSpent) {
									this.db.insertEvents([
										{
											accountId: account.accountId,
											type: "spent",
											txid: tx.txid,
											vout: match.outputIndex,
											k: match.k,
											labelIndex: match.labelIndex ?? null,
											blockHeight: tw.blockHeight,
											blockHash: blockRec?.hash ?? null,
											blockTime,
											spentInTxid,
											createdAt: new Date().toISOString(),
										},
									]);
								}
							} else if (existing.spentInTxid === null) {
								const txOut = await this.rpcClient.getTxOut(tx.txid, match.outputIndex, false);
								if (txOut === null) {
									const spentInTxid = "unknown";
									this.db.markOutputSpent(
										account.accountId,
										tx.txid,
										match.outputIndex,
										spentInTxid,
									);
									this.db.insertEvents([
										{
											accountId: account.accountId,
											type: "spent",
											txid: tx.txid,
											vout: match.outputIndex,
											k: match.k,
											labelIndex: match.labelIndex ?? null,
											blockHeight: tw.blockHeight,
											blockHash: existing.blockHash,
											blockTime: this.db.getBlockByHeight(tw.blockHeight)?.timestamp ?? null,
											spentInTxid,
											createdAt: new Date().toISOString(),
										},
									]);
								}
							}
						}
					}
				} catch (error) {
					failure ??= { error };
					continue;
				} finally {
					b_scan.fill(0); // Zeroize decrypted private key
				}
			}

			// Advance backfill height
			const newBackfillHeight = toHeight + 1;
			this.db.updateAccount(account.accountId, {
				backfillHeight: newBackfillHeight,
				lastSeenAt: account.lastSeenAt,
			});

			accountsProcessed++;
		}

		if (failure) throw failure.error;
		return accountsProcessed;
	}

	/**
	 * Run backfill to completion for all accounts up to the current tip.
	 */
	async backfillToTip(): Promise<void> {
		while (true) {
			const processed = await this.processBackfillStep();
			if (processed === 0) {
				break;
			}
		}
	}

	/**
	 * Start background backfill worker loop.
	 */
	start(): void {
		if (this.isRunning) return;
		this.isRunning = true;

		void this.poll();
	}

	private async poll(): Promise<void> {
		this.timerId = null;
		if (!this.isRunning) return;
		let processed = 0;
		try {
			processed = await this.processBackfillStep();
		} catch (err) {
			logger.error("Unhandled error in backfill loop", err);
		} finally {
			if (this.isRunning) {
				// No pause while there is history left; the timer lets requests in between batches.
				this.timerId = setTimeout(() => this.poll(), processed > 0 ? 0 : this.pollIntervalMs);
			}
		}
	}

	/**
	 * An account was registered or moved its birthday: look for its history now, not at the next poll.
	 */
	wake(): void {
		// Without a timer a step is running, and the next one starts by itself if work is left.
		if (!this.isRunning || !this.timerId) return;
		clearTimeout(this.timerId);
		this.timerId = null;
		void this.poll();
	}

	/**
	 * Stop background backfill worker loop.
	 */
	stop(): void {
		this.isRunning = false;
		if (this.timerId) {
			clearTimeout(this.timerId);
			this.timerId = null;
		}
	}
}
