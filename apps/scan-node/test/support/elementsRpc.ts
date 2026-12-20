// Test-only: an in-memory Elements RPC for deterministic ingestion, tip and reorg tests.
import { type ElementsRpcClient, ElementsRpcError } from "../../src/elements/rpcClient";
import type { ElementsBlock, ElementsRpcTx } from "../../src/elements/types";

/**
 * Mock Elements RPC client for deterministic testing of block ingestion,
 * chain tips, and reorgs.
 */
export class MockElementsRpcClient implements ElementsRpcClient {
	private blocksByHash = new Map<string, ElementsBlock>();
	private heightToHash = new Map<number, string>();
	private rawTransactions = new Map<string, ElementsRpcTx | string>();
	private mempoolTxids: string[] = [];
	private explicitlySpentOutputs = new Set<string>();
	chain = "liquidtestnet";

	/**
	 * Append a new block to the mock chain.
	 */
	addBlock(block: ElementsBlock): void {
		this.blocksByHash.set(block.hash, block);
		this.heightToHash.set(block.height, block.hash);
		for (const tx of block.tx) {
			if (typeof tx === "object" && tx !== null) {
				this.rawTransactions.set(tx.txid, tx);
			}
		}
	}

	/**
	 * Simulate a reorg by rewiring the height-to-hash mapping from a fork point.
	 */
	setFork(newBlocks: ElementsBlock[]): void {
		for (const block of newBlocks) {
			this.blocksByHash.set(block.hash, block);
			this.heightToHash.set(block.height, block.hash);
			for (const tx of block.tx) {
				if (typeof tx === "object" && tx !== null) {
					this.rawTransactions.set(tx.txid, tx);
				}
			}
		}
		// Clear any heights beyond the new tip
		const maxNewHeight = Math.max(...newBlocks.map((b) => b.height));
		for (const h of Array.from(this.heightToHash.keys())) {
			if (h > maxNewHeight) {
				this.heightToHash.delete(h);
			}
		}
	}

	addMempoolTx(txid: string, tx?: ElementsRpcTx | string): void {
		this.mempoolTxids.push(txid);
		if (tx) {
			this.rawTransactions.set(txid, tx);
		}
	}

	removeMempoolTx(txid: string): void {
		this.mempoolTxids = this.mempoolTxids.filter((id) => id !== txid);
	}

	/** Evict a transaction for good: like elementsd with txindex after a never-mined tx expires. */
	evictTransaction(txid: string): void {
		this.removeMempoolTx(txid);
		this.rawTransactions.delete(txid);
	}

	async getBlockCount(): Promise<number> {
		if (this.heightToHash.size === 0) return 0;
		return Math.max(...Array.from(this.heightToHash.keys()));
	}

	async getBlockHash(height: number): Promise<string> {
		const hash = this.heightToHash.get(height);
		if (!hash) {
			throw new Error(`Block height ${height} not found`);
		}
		return hash;
	}

	async getBlock(hash: string, _verbosity = 3): Promise<ElementsBlock> {
		const block = this.blocksByHash.get(hash);
		if (!block) {
			throw new Error(`Block hash ${hash} not found`);
		}
		return block;
	}

	async getRawTransaction(txid: string, verbose = true): Promise<ElementsRpcTx | string> {
		const tx = this.rawTransactions.get(txid) ?? this.findBlockTx(txid);
		if (!tx) {
			throw new ElementsRpcError("No such mempool or blockchain transaction", -5);
		}
		if (verbose && typeof tx === "object") {
			const blockhash = this.findBlockHashOf(txid);
			if (blockhash) return { ...tx, blockhash };
		}
		if (!verbose && typeof tx === "object" && tx !== null && (tx as any).hex) {
			return (tx as any).hex;
		}
		return tx;
	}

	private findBlockHashOf(txid: string): string | undefined {
		for (const hash of this.heightToHash.values()) {
			const block = this.blocksByHash.get(hash);
			if (block?.tx.some((btx) => typeof btx === "object" && btx?.txid === txid)) return hash;
		}
		return undefined;
	}

	private findBlockTx(txid: string): ElementsRpcTx | undefined {
		const hash = this.findBlockHashOf(txid);
		const btx = hash
			? this.blocksByHash.get(hash)?.tx.find((t) => typeof t === "object" && t?.txid === txid)
			: undefined;
		return typeof btx === "object" ? btx : undefined;
	}

	async getBlockchainInfo(): Promise<{ chain: string }> {
		return { chain: this.chain };
	}

	async getRawMempool(): Promise<string[]> {
		return [...this.mempoolTxids];
	}

	markOutputSpent(txid: string, vout: number): void {
		this.explicitlySpentOutputs.add(`${txid}:${vout}`);
	}

	async getTxOut(txid: string, vout: number, includeMempool = false): Promise<any | null> {
		if (this.explicitlySpentOutputs.has(`${txid}:${vout}`)) {
			return null;
		}

		// Check active blocks in the chain
		for (const hash of this.heightToHash.values()) {
			const block = this.blocksByHash.get(hash);
			if (!block) continue;
			for (const btx of block.tx) {
				if (typeof btx === "object" && btx !== null && btx.vin) {
					for (const vin of btx.vin) {
						if (vin.txid === txid && vin.vout === vout) {
							return null;
						}
					}
				}
			}
		}

		if (includeMempool) {
			for (const mTxid of this.mempoolTxids) {
				const mtx = this.rawTransactions.get(mTxid);
				if (typeof mtx === "object" && mtx !== null && mtx.vin) {
					for (const vin of mtx.vin) {
						if (vin.txid === txid && vin.vout === vout) {
							return null;
						}
					}
				}
			}
		}

		const tx = this.rawTransactions.get(txid);
		if (typeof tx === "object" && tx !== null && tx.vout && tx.vout[vout]) {
			const tipHeight =
				this.heightToHash.size > 0 ? Math.max(...Array.from(this.heightToHash.keys())) : 0;
			return {
				bestblock: this.heightToHash.get(tipHeight) ?? "mock_tip",
				confirmations: 1,
				value: tx.vout[vout].value,
				scriptPubKey: tx.vout[vout].scriptPubKey,
			};
		}

		if (tx) {
			return {
				bestblock: "mock_tip",
				confirmations: 1,
			};
		}

		return null;
	}
}
