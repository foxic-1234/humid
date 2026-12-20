// Test-only: an in-memory elementsd for ingestion and reorg tests.
import type { ElementsRpcClient } from "../src/elements/rpcClient";
import type { ElementsBlock, ElementsRpcTx } from "../src/elements/types";

export class MockElementsRpc implements ElementsRpcClient {
	chain = "liquidtestnet";
	private blocks: ElementsBlock[] = [];
	calls = 0;
	/** Unconfirmed transactions, in `getrawmempool` order. */
	mempool: ElementsRpcTx[] = [];
	/** Mined transactions `getrawtransaction` finds besides the blocks' (txindex). */
	mined: ElementsRpcTx[] = [];

	/** Replace the chain from `height` up with blocks holding `txsAt(h)`, linked to what is below. */
	build(height: number, tip: number, txsAt: (h: number) => ElementsRpcTx[] = () => [], fork = "") {
		this.blocks.length = height;
		for (let h = height; h <= tip; h++) {
			this.blocks.push({
				hash: `${fork}${h}`.padStart(64, "0"),
				height: h,
				previousblockhash: h === 0 ? undefined : this.blocks[h - 1]!.hash,
				time: 1_700_000_000 + h * 60,
				tx: [coinbase(h), ...txsAt(h)],
			});
		}
	}

	async getBlockCount(): Promise<number> {
		return this.blocks.length - 1;
	}

	async getBlockHash(height: number): Promise<string> {
		this.calls++;
		const block = this.blocks[height];
		if (!block) throw new Error(`Block height ${height} out of range`);
		return block.hash;
	}

	async getBlock(hash: string): Promise<ElementsBlock> {
		this.calls++;
		const block = this.blocks.find((b) => b.hash === hash);
		if (!block) throw new Error(`Block ${hash} not found`);
		return block;
	}

	async getBlockchainInfo(): Promise<{ chain: string }> {
		return { chain: this.chain };
	}

	async getRawMempool(): Promise<string[]> {
		return this.mempool.map((tx) => tx.txid);
	}

	/** As elementsd answers: without prevouts, with a serialization. */
	async getRawTransaction(txid: string): Promise<ElementsRpcTx> {
		this.calls++;
		const tx = [...this.mempool, ...this.mined, ...this.blocks.flatMap((b) => b.tx)].find(
			(t) => t.txid === txid,
		);
		if (!tx) throw new Error("No such mempool or blockchain transaction");
		return {
			...structuredClone(tx),
			vin: tx.vin.map(({ prevout: _, ...vin }) => structuredClone(vin)),
			hex: `0200${txid}`,
		};
	}
}

function coinbase(height: number): ElementsRpcTx {
	return {
		txid: height.toString(16).padStart(64, "c"),
		vin: [{ coinbase: "00" }],
		vout: [{ n: 0, scriptPubKey: { hex: "6a" } }],
	};
}
