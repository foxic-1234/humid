import { indexBlock } from "./blockIndex";
import {
	type ElementsRpcClient,
	isChainForNetwork,
	type TweakServerNetwork,
} from "./elements/rpcClient";
import type { ElementsBlock } from "./elements/types";
import { logger } from "./logger";
import type { BlockStore } from "./store";

/** Liquid blocks are final after two confirmations; a deeper reorg needs an operator. */
export const MAX_REORG_DEPTH = 100;

export type IngestorOptions = {
	network: TweakServerNetwork;
	/** The first block to index on an empty database. */
	startHeight: number;
	policyAsset?: string;
	/** Blocks fetched and stored per step. */
	batchSize?: number;
	/** `getblock` calls in flight at once. */
	concurrency?: number;
	pollIntervalMs?: number;
};

const WAIT_LOG_INTERVAL_MS = 5 * 60_000;

/** Map `items` through `fn` with at most `limit` calls running, keeping their order. */
async function mapLimit<T, R>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = Array.from({ length: items.length });
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			results[i] = await fn(items[i]!);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

/** Follows elementsd's best chain into the store, rolling back blocks a reorg replaced. */
export class Ingestor {
	private chainChecked = false;
	private running = false;
	private waitLoggedAt = -Infinity;
	private timer: ReturnType<typeof setTimeout> | undefined;
	/** Whether the last step found the store at elementsd's tip. */
	synced = false;

	constructor(
		private rpc: ElementsRpcClient,
		private store: BlockStore,
		private options: IngestorOptions,
	) {}

	/**
	 * Refuse to index a chain other than the configured network: a mainnet server pointed at a
	 * testnet elementsd would otherwise serve the wrong chain without any error.
	 */
	private async assertChain(): Promise<void> {
		if (this.chainChecked) return;
		const { chain } = await this.rpc.getBlockchainInfo();
		if (!isChainForNetwork(this.options.network, chain)) {
			throw new Error(`elementsd runs chain "${chain}", not ${this.options.network}`);
		}
		this.chainChecked = true;
	}

	/** Drop stored blocks down to the highest one still on elementsd's chain at or below `height`. */
	private async rollBack(height: number): Promise<void> {
		const lowest = this.store.lowest() ?? 0;
		const floor = Math.max(lowest, height - MAX_REORG_DEPTH);
		for (let h = height; h >= floor; h--) {
			const stored = this.store.hashAt(h);
			if (stored && stored === (await this.rpc.getBlockHash(h))) {
				const dropped = this.store.deleteAbove(h);
				logger.warn(`Reorg: dropped ${dropped} block(s) above ${h}`);
				return;
			}
		}
		if (floor === lowest) {
			// Every stored block was replaced: start over from the configured height.
			const dropped = this.store.deleteAbove(-1);
			logger.warn(`Reorg replaced every stored block: dropped ${dropped}`);
			return;
		}
		throw new Error(`No common ancestor within ${MAX_REORG_DEPTH} blocks of ${height}`);
	}

	/** Now and then, say what an empty server waits for: elementsd's first sync takes hours. */
	private logWaiting(rpcTip: number, from: number): void {
		if (Date.now() - this.waitLoggedAt < WAIT_LOG_INTERVAL_MS) return;
		this.waitLoggedAt = Date.now();
		logger.info(`Waiting for elementsd: at block ${rpcTip}, indexing starts at ${from}`);
	}

	/** Index the next batch of blocks; returns how many were stored. */
	async syncStep(): Promise<number> {
		await this.assertChain();
		const rpcTip = await this.rpc.getBlockCount();
		const tip = this.store.tip();
		if (tip && (tip.height > rpcTip || (await this.rpc.getBlockHash(tip.height)) !== tip.hash)) {
			await this.rollBack(Math.min(tip.height, rpcTip));
			this.synced = false;
			return 0;
		}

		const from = tip ? tip.height + 1 : this.options.startHeight;
		if (from > rpcTip) {
			// Nothing is stored yet and elementsd is still below the first block to index.
			if (!tip) this.logWaiting(rpcTip, from);
			this.synced = tip !== null;
			return 0;
		}
		this.synced = false;
		const to = Math.min(rpcTip, from + (this.options.batchSize ?? 100) - 1);
		const heights = Array.from({ length: to - from + 1 }, (_, i) => from + i);
		const blocks = await mapLimit(heights, this.options.concurrency ?? 8, async (h) =>
			this.rpc.getBlock(await this.rpc.getBlockHash(h), 3),
		);

		// Store only the blocks that extend the stored chain: a reorg during the fetch leaves the
		// rest for the next step, whose tip check finds it.
		const linked: ElementsBlock[] = [];
		let prevHash = tip?.hash;
		for (const [i, block] of blocks.entries()) {
			if (block.height !== heights[i]) {
				throw new Error(`elementsd returned block ${block.height} for height ${heights[i]}`);
			}
			if (prevHash !== undefined && block.previousblockhash !== prevHash) break;
			linked.push(block);
			prevHash = block.hash;
		}
		this.store.insert(linked.map((b) => indexBlock(b, this.options.policyAsset)));
		return linked.length;
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		const poll = async () => {
			if (!this.running) return;
			let stored = 0;
			try {
				stored = await this.syncStep();
				if (stored > 0) logger.info(`Indexed up to ${this.store.tip()?.height}`);
			} catch (err) {
				logger.error("Index step failed", err);
			}
			// Keep going without a pause while catching up.
			if (this.running) this.timer = setTimeout(poll, stored > 0 ? 0 : this.options.pollIntervalMs);
		};
		void poll();
	}

	stop(): void {
		this.running = false;
		clearTimeout(this.timer);
	}
}
