// Test-only: an in-memory elementsd for ingestion and reorg tests.
import type { ElementsRpcClient } from "../src/elements/rpcClient";
import type { ElementsBlock, ElementsRpcTx } from "../src/elements/types";

export class MockElementsRpc implements ElementsRpcClient {
	chain = "liquidtestnet";
	private blocks: ElementsBlock[] = [];
	calls = 0;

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
}

function coinbase(height: number): ElementsRpcTx {
	return {
		txid: height.toString(16).padStart(64, "c"),
		vin: [{ coinbase: "00" }],
		vout: [{ n: 0, scriptPubKey: { hex: "6a" } }],
	};
}
