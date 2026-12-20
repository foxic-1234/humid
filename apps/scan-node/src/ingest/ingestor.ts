import type { DatabaseAdapter } from "../db/types";
import {
	type ElementsRpcClient,
	isChainForNetwork,
	isTxNotFoundError,
} from "../elements/rpcClient";
import type { ElementsRpcTx } from "../elements/types";
import { logger } from "../logger/sanitizedLogger";
import type { AccountMatcher } from "../matcher/matcher";
import type { SpendTracker } from "../matcher/spendTracker";
import type { MempoolTweakCache } from "../tweaks/tweakCache";
import { computeBlockTweaks, resolveTxPrevouts } from "../tweaks/tweakCalculator";
import type { NodeStatus } from "./nodeStatus";
import { detectAndResolveReorg } from "./reorg";

/** `getblock` calls in flight while catching up. */
const BLOCKS_IN_FLIGHT = 8;

export interface IngestorOptions {
	startHeight?: number;
	batchSize?: number;
	pollIntervalMs?: number;
	syncMempool?: boolean;
	matcher?: AccountMatcher;
	spendTracker?: SpendTracker;
	/** When set, ingestion starts only once elementsd is checked to run this network's chain. */
	network?: string;
}

const WAIT_LOG_INTERVAL_MS = 5 * 60_000;

export class ChainIngestor {
	private rpcClient: ElementsRpcClient;
	private db: DatabaseAdapter;
	private status: NodeStatus;
	private mempoolCache: MempoolTweakCache;
	private matcher?: AccountMatcher;
	private spendTracker?: SpendTracker;
	private startHeight: number;
	private waitLoggedAt = -Infinity;
	private batchSize: number;
	private pollIntervalMs: number;
	private shouldSyncMempool: boolean;
	// Mempool txids already fetched, so a transaction is fetched once while it stays in the mempool
	private seenMempoolTxids = new Set<string>();
	// Mempool txids whose spends were reported: a transaction retried later must not report them again
	private mempoolSpendsReported = new Set<string>();
	private network?: string;
	private chainChecked = false;
	private isRunning = false;
	private timerId: any = null;

	constructor(
		rpcClient: ElementsRpcClient,
		db: DatabaseAdapter,
		status: NodeStatus,
		mempoolCache: MempoolTweakCache,
		options: IngestorOptions = {},
	) {
		this.rpcClient = rpcClient;
		this.db = db;
		this.status = status;
		this.mempoolCache = mempoolCache;
		this.matcher = options.matcher;
		this.spendTracker = options.spendTracker;
		this.startHeight = options.startHeight ?? 0;
		this.batchSize = options.batchSize ?? 100;
		this.pollIntervalMs = options.pollIntervalMs ?? 5000;
		this.shouldSyncMempool = options.syncMempool ?? true;
		this.network = options.network;
	}

	/**
	 * Refuse to ingest a chain other than the configured network: a mainnet node pointed at a
	 * testnet elementsd would otherwise index the wrong chain without any error.
	 */
	private async assertChainMatchesNetwork(): Promise<void> {
		if (this.chainChecked || !this.network) return;
		const { chain } = await this.rpcClient.getBlockchainInfo();
		if (!isChainForNetwork(this.network, chain)) {
			throw new Error(
				`elementsd runs chain "${chain}", which is not ${this.network}; refusing to ingest`,
			);
		}
		this.chainChecked = true;
	}

	/**
	 * Perform a single sync step catching up towards chain tip.
	 * Returns the number of blocks ingested in this step.
	 */
	async syncStep(): Promise<number> {
		try {
			await this.assertChainMatchesNetwork();
			const rpcTip = await this.rpcClient.getBlockCount();
			const localTip = this.db.getTipBlock();

			// Detect if current stored tip has been replaced/reorged
			if (localTip) {
				if (localTip.height > rpcTip) {
					logger.warn(`Local tip ${localTip.height} exceeds RPC tip ${rpcTip}. Rolling back...`);
					await detectAndResolveReorg(rpcTip, this.rpcClient, this.db);
					return 0;
				}

				let rpcHashAtLocalTip: string | null = null;
				try {
					rpcHashAtLocalTip = await this.rpcClient.getBlockHash(localTip.height);
				} catch (err) {
					logger.debug(`Could not check RPC block hash at local tip ${localTip.height}`, err);
				}

				if (rpcHashAtLocalTip && localTip.hash.toLowerCase() !== rpcHashAtLocalTip.toLowerCase()) {
					logger.warn(
						`Tip reorg detected: stored tip ${localTip.height} (${localTip.hash}) differs from RPC (${rpcHashAtLocalTip})`,
					);
					await detectAndResolveReorg(localTip.height, this.rpcClient, this.db);
					return 0;
				}
			}

			const currentLocalTip = this.db.getTipBlock();
			const nextHeight = currentLocalTip ? currentLocalTip.height + 1 : this.startHeight;

			if (nextHeight > rpcTip && !currentLocalTip) {
				// elementsd's first sync takes hours: say now and then what the node waits for.
				this.status.syncState = "syncing";
				if (Date.now() - this.waitLoggedAt >= WAIT_LOG_INTERVAL_MS) {
					this.waitLoggedAt = Date.now();
					logger.info(
						`Waiting for elementsd: at block ${rpcTip}, indexing starts at ${nextHeight}`,
					);
				}
				return 0;
			}
			if (nextHeight > rpcTip) {
				this.status.syncState = "synced";
				if (this.shouldSyncMempool) {
					await this.syncMempool();
				}
				return 0;
			}

			this.status.syncState = "syncing";
			const targetHeight = Math.min(nextHeight + this.batchSize - 1, rpcTip);
			let blocksIngested = 0;

			// A few blocks ahead at once; they are still checked and stored strictly in order.
			const fetchBlock = (h: number) => {
				const pending = this.rpcClient
					.getBlockHash(h)
					.then((hash) => this.rpcClient.getBlock(hash, 3));
				pending.catch(() => {});
				return pending;
			};
			const ahead: Array<ReturnType<typeof fetchBlock>> = [];
			let nextFetch = nextHeight;

			for (let h = nextHeight; h <= targetHeight; h++) {
				while (nextFetch <= targetHeight && ahead.length < BLOCKS_IN_FLIGHT) {
					ahead.push(fetchBlock(nextFetch++));
				}
				const block = await ahead.shift()!;

				// Reorg detection: verify previous block hash matches stored previous block
				if (h > 0) {
					const storedPrev = this.db.getBlockByHeight(h - 1);
					const incomingPrevHash = (block.previousblockhash || "").toLowerCase();
					if (
						storedPrev &&
						incomingPrevHash &&
						incomingPrevHash !== storedPrev.hash.toLowerCase()
					) {
						logger.warn(
							`Reorg detected: block ${h} expects prev ${incomingPrevHash}, but DB has ${storedPrev.hash}`,
						);
						await detectAndResolveReorg(h, this.rpcClient, this.db);
						// Rollback occurred; break out to restart sync from common ancestor
						break;
					}
				}

				// Compute tweaks for all P2TR transactions in the block
				const tweaks = computeBlockTweaks(block);

				// Keys are decrypted up front (async); matching + persistence then run in ONE sync tx,
				// so a block is marked ingested only if its matches and spends were committed too.
				const accounts = this.matcher ? await this.matcher.getActiveAccounts() : [];
				this.db.transaction(() => {
					this.db.insertBlock({
						height: block.height,
						hash: block.hash,
						prevHash: block.previousblockhash || "",
						timestamp: block.time,
					});

					if (tweaks.length > 0) {
						this.db.insertTxTweaks(tweaks);
					}

					if (this.matcher && tweaks.length > 0) {
						this.matcher.matchBlockSync(block, tweaks, accounts);
					}
					this.spendTracker?.processBlockSpends(block);
				});

				// Clean up mempool cache for transactions confirmed in this block
				for (const tweak of tweaks) {
					this.mempoolCache.removeMempoolTx(tweak.txid);
				}

				blocksIngested++;
			}

			const currentTip = this.db.getTipBlock();
			if (currentTip && currentTip.height >= rpcTip) {
				this.status.syncState = "synced";
			}

			return blocksIngested;
		} catch (err) {
			logger.error("Error in syncStep", err);
			this.status.syncState = "error";
			throw err;
		}
	}

	/**
	 * Synchronize mempool transactions and compute tweaks in-memory, then report matched payments
	 * that left the mempool without being mined.
	 */
	async syncMempool(): Promise<void> {
		let mempool: Set<string>;
		try {
			mempool = new Set(await this.rpcClient.getRawMempool());
		} catch (err) {
			logger.debug("Failed to sync mempool", err);
			return;
		}

		// Forget transactions that left the mempool, so the cache and the seen set stay bounded and
		// a re-broadcast transaction is matched again.
		for (const record of this.mempoolCache.getAll()) {
			if (!mempool.has(record.txid)) this.mempoolCache.removeMempoolTx(record.txid);
		}
		for (const txid of this.seenMempoolTxids) {
			if (!mempool.has(txid)) this.seenMempoolTxids.delete(txid);
		}
		for (const txid of this.mempoolSpendsReported) {
			if (!mempool.has(txid)) this.mempoolSpendsReported.delete(txid);
		}

		const parentCache = new Map<string, ElementsRpcTx | string>();
		for (const txid of mempool) {
			if (this.seenMempoolTxids.has(txid)) continue;
			try {
				const rawTx = await this.rpcClient.getRawTransaction(txid, true);
				if (typeof rawTx === "object" && rawTx !== null) {
					if (this.spendTracker && !this.mempoolSpendsReported.has(txid)) {
						this.spendTracker.processMempoolSpends(rawTx as ElementsRpcTx);
						this.mempoolSpendsReported.add(txid);
					}
					await resolveTxPrevouts(rawTx as ElementsRpcTx, this.rpcClient, parentCache);
					const tweakRecord = this.mempoolCache.addMempoolTx(rawTx as ElementsRpcTx);
					if (tweakRecord && this.matcher) {
						await this.matcher.matchMempoolTx(rawTx as ElementsRpcTx, tweakRecord.tweak);
					}
				}
				this.seenMempoolTxids.add(txid);
			} catch (txErr) {
				logger.debug(`Mempool tx ${txid} no longer available or tweak failed`, txErr);
			}
		}

		await this.dropEvictedPayments(mempool);
	}

	/**
	 * A matched output with no block whose transaction is neither in the mempool nor in a block was
	 * evicted or replaced: delete it and tell the wallet with a `dropped` event. A transaction mined
	 * in a block not ingested yet still has a `blockhash` (txindex), so it is left for the block.
	 */
	private async dropEvictedPayments(mempool: Set<string>): Promise<void> {
		for (const txid of this.db.getUnconfirmedOutputTxids()) {
			if (mempool.has(txid)) continue;
			let mined = false;
			try {
				const tx = await this.rpcClient.getRawTransaction(txid, true);
				mined = typeof tx === "object" && tx !== null && Boolean(tx.blockhash);
			} catch (err) {
				// elementsd: "No such mempool or blockchain transaction". Any other failure (the RPC is
				// unreachable) must not drop a payment, so it is retried on the next sync.
				if (!isTxNotFoundError(err)) {
					logger.debug(`Could not check unconfirmed tx ${txid}`, err);
					continue;
				}
			}
			if (mined) continue;
			const dropped = this.db.dropUnconfirmedOutputs(txid);
			logger.info(`Dropped ${dropped} unconfirmed output(s) of evicted tx ${txid}`);
		}
	}

	/**
	 * Run sync loop continuously until caught up.
	 */
	async syncToTip(): Promise<void> {
		while (true) {
			const ingested = await this.syncStep();
			const rpcTip = await this.rpcClient.getBlockCount();
			const localTip = this.db.getTipBlock();
			if (localTip && localTip.height >= rpcTip && ingested === 0) {
				break;
			}
		}
	}

	/**
	 * Start background polling service.
	 */
	start(): void {
		if (this.isRunning) return;
		this.isRunning = true;

		const poll = async () => {
			if (!this.isRunning) return;
			let ingested = 0;
			try {
				ingested = await this.syncStep();
			} catch (err) {
				logger.error("Unhandled error in ingest poll cycle", err);
			} finally {
				if (this.isRunning) {
					this.timerId = setTimeout(poll, ingested > 0 ? 0 : this.pollIntervalMs);
				}
			}
		};

		poll();
	}

	/**
	 * Stop background polling service.
	 */
	stop(): void {
		this.isRunning = false;
		if (this.timerId) {
			clearTimeout(this.timerId);
			this.timerId = null;
		}
	}
}
