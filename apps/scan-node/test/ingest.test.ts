import { describe, expect, it } from "bun:test";

import { toP2wpkhScriptPubKeyHex } from "@humid/sp-core";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { createDatabase } from "../src/db";
import type { ElementsBlock } from "../src/elements/types";
import { ChainIngestor } from "../src/ingest/ingestor";
import { NodeStatus } from "../src/ingest/nodeStatus";
import { MempoolTweakCache } from "../src/tweaks/tweakCache";
import { MockElementsRpcClient } from "./support/elementsRpc";

function makeBlock(height: number, prevHash: string, hashSuffix = "main"): ElementsBlock {
	return {
		height,
		hash: `hash_${height}_${hashSuffix}`.padStart(64, "0"),
		previousblockhash: height === 0 ? "" : prevHash,
		confirmations: 1,
		size: 200,
		version: 1,
		merkleroot: "0".repeat(64),
		tx: [],
		time: 1700000000 + height * 60,
	};
}

describe("elementsd chain check", () => {
	const ingestOn = async (network: string, chain: string) => {
		const db = createDatabase(":memory:");
		const mockRpc = new MockElementsRpcClient();
		mockRpc.chain = chain;
		mockRpc.addBlock(makeBlock(0, ""));
		const status = new NodeStatus();
		const ingestor = new ChainIngestor(mockRpc, db, status, new MempoolTweakCache(), { network });
		const result = await ingestor.syncStep().then(
			() => "ingested",
			(err: Error) => err.message,
		);
		return { result, status, tip: db.getTipBlock() };
	};

	it("refuses to ingest a testnet chain as mainnet", async () => {
		const { result, status, tip } = await ingestOn("liquid-mainnet", "liquidtestnet");
		expect(result).toContain('elementsd runs chain "liquidtestnet"');
		expect(status.syncState).toBe("error");
		expect(tip).toBeNull();
	});

	it("refuses a public chain as regtest", async () => {
		expect((await ingestOn("liquid-regtest", "liquidv1")).result).toContain("refusing to ingest");
	});

	it.each([
		["liquid-mainnet", "liquidv1"],
		["liquid-testnet", "liquidtestnet"],
		["liquid-regtest", "liquidregtest"],
	])("ingests %s from elementsd chain %s", async (network, chain) => {
		const { result, tip } = await ingestOn(network, chain);
		expect(result).toBe("ingested");
		expect(tip?.height).toBe(0);
	});
});

describe("Chain Ingest & Reorg Handling", () => {
	it("asks for blocks ahead, but stores them in order", async () => {
		const db = createDatabase(":memory:");
		const mockRpc = new MockElementsRpcClient();
		let prev = "";
		for (let h = 0; h <= 40; h++) {
			const block = makeBlock(h, prev);
			mockRpc.addBlock(block);
			prev = block.hash;
		}
		let inFlight = 0;
		let most = 0;
		const getBlock = mockRpc.getBlock.bind(mockRpc);
		mockRpc.getBlock = (async (hash: string, verbosity: number) => {
			most = Math.max(most, ++inFlight);
			// Later blocks answer first.
			await new Promise((resolve) => setTimeout(resolve, 5 - (inFlight % 5)));
			inFlight--;
			return getBlock(hash, verbosity as 3);
		}) as unknown as typeof mockRpc.getBlock;
		const ingestor = new ChainIngestor(mockRpc, db, new NodeStatus(), new MempoolTweakCache(), {
			network: "liquid-testnet",
		});

		while ((db.getTipBlock()?.height ?? -1) < 40) await ingestor.syncStep();

		expect(most).toBeGreaterThan(1);
		for (let h = 1; h <= 40; h++) {
			expect(db.getBlockByHeight(h)?.prevHash).toBe(db.getBlockByHeight(h - 1)!.hash);
		}
	});

	it("ingests blocks sequentially from genesis to tip", async () => {
		const db = createDatabase(":memory:");
		const mockRpc = new MockElementsRpcClient();
		const status = new NodeStatus();
		const mempoolCache = new MempoolTweakCache();

		// Create chain of 5 blocks
		let prevHash = "";
		for (let h = 0; h <= 5; h++) {
			const b = makeBlock(h, prevHash);
			mockRpc.addBlock(b);
			prevHash = b.hash;
		}

		const ingestor = new ChainIngestor(mockRpc, db, status, mempoolCache, {
			batchSize: 10,
		});

		await ingestor.syncToTip();

		const tip = db.getTipBlock();
		expect(tip).not.toBeNull();
		expect(tip?.height).toBe(5);
		expect(tip?.hash).toBe(prevHash);

		expect(status.syncState).toBe("synced");

		db.close();
	});

	it("detects reorg and rolls back orphaned blocks to common ancestor", async () => {
		const db = createDatabase(":memory:");
		const mockRpc = new MockElementsRpcClient();
		const status = new NodeStatus();
		const mempoolCache = new MempoolTweakCache();

		// Initial chain: 0 -> 1 -> 2 -> 3 -> 4 -> 5
		const initialChain: ElementsBlock[] = [];
		let prev = "";
		for (let h = 0; h <= 5; h++) {
			const b = makeBlock(h, prev, "branchA");
			initialChain.push(b);
			mockRpc.addBlock(b);
			prev = b.hash;
		}

		const ingestor = new ChainIngestor(mockRpc, db, status, mempoolCache, {
			batchSize: 10,
		});

		// Sync initial chain
		await ingestor.syncToTip();
		expect(db.getTipBlock()?.height).toBe(5);
		expect(db.getTipBlock()?.hash).toBe(initialChain[5]!.hash);

		// Now simulate reorg: fork from block 2 with branchB: 2 -> 3' -> 4' -> 5' -> 6'
		const forkBlocks: ElementsBlock[] = [];
		let forkPrev = initialChain[2]!.hash; // connects to block 2
		for (let h = 3; h <= 6; h++) {
			const b = makeBlock(h, forkPrev, "branchB");
			forkBlocks.push(b);
			forkPrev = b.hash;
		}

		// Apply fork in mock RPC
		mockRpc.setFork(forkBlocks);

		// Sync again; should detect reorg, rollback 3..5, and ingest 3'..6'
		await ingestor.syncToTip();

		const newTip = db.getTipBlock();
		expect(newTip).not.toBeNull();
		expect(newTip?.height).toBe(6);
		expect(newTip?.hash).toBe(forkBlocks[3]!.hash);

		// Check that block 3 in DB is from branchB, not branchA
		const block3 = db.getBlockByHeight(3);
		expect(block3?.hash).toBe(forkBlocks[0]!.hash);
		expect(block3?.hash).not.toBe(initialChain[3]!.hash);

		expect(db.getTipBlock()?.height).toBe(6);
		expect(status.syncState).toBe("synced");

		db.close();
	});

	it("atomic block ingest rolls back block and tweaks if matcher fails", async () => {
		const db = createDatabase(":memory:");
		const mockRpc = new MockElementsRpcClient();
		const status = new NodeStatus();
		const mempoolCache = new MempoolTweakCache();

		// Add genesis block 0
		const b0 = makeBlock(0, "");
		mockRpc.addBlock(b0);

		// Add block 1 with a valid Taproot transaction that produces tweaks
		const b1 = makeBlock(1, b0.hash);
		const privkey = new Uint8Array(32);
		privkey[31] = 1;
		const pubkey = secp256k1.Point.fromPrivateKey(privkey).toRawBytes(true);

		const tx: any = {
			txid: "tx_atomic_test_001",
			version: 2,
			locktime: 0,
			vin: [
				{
					txid: "01".repeat(32),
					vout: 0,
					prevout: {
						value: 100000,
						scriptPubKey: { hex: toP2wpkhScriptPubKeyHex(pubkey), type: "v0_p2wpkh" },
					},
					txinwitness: ["", bytesToHex(pubkey)],
				},
			],
			vout: [
				{
					n: 0,
					value: 90000,
					scriptPubKey: { hex: `5120${"cc".repeat(32)}`, type: "v1_p2tr" },
				},
			],
		};
		b1.tx = [tx];
		mockRpc.addBlock(b1);

		// Failing matcher that throws during synchronous block matching
		const failingMatcher: any = {
			getActiveAccounts: async () => [
				{
					accountId: "acc1",
					b_scan: new Uint8Array(32),
					B_spend: new Uint8Array(33),
					labelIndices: [],
					birthdayHeight: 0,
				},
			],
			matchBlockSync: () => {
				throw new Error("Matcher fatal error: simulated crash during block matching");
			},
			notifyEvent: () => {},
		};

		const ingestor = new ChainIngestor(mockRpc, db, status, mempoolCache, {
			batchSize: 1,
			matcher: failingMatcher,
		});

		// First step ingests genesis block 0 (no tweaks, matches succeed/skip)
		const firstStep = await ingestor.syncStep();
		expect(firstStep).toBe(1);
		expect(db.getBlockByHeight(0)).not.toBeNull();

		// Second step tries to ingest block 1 with failing matcher
		await expect(ingestor.syncStep()).rejects.toThrow("Matcher fatal error");

		// Block 1 and its tweaks MUST NOT exist in DB because transaction rolled back atomically
		expect(db.getBlockByHeight(1)).toBeNull();
		expect(db.getTweaksByHeight(1)).toHaveLength(0);
		expect(db.getTipBlock()?.height).toBe(0);

		// Metrics should reflect error sync state
		expect(status.syncState).toBe("error");

		// Now replace failing matcher with a working one
		const workingMatcher: any = {
			getActiveAccounts: async () => [],
			matchBlockSync: () => [],
			notifyEvent: () => {},
		};
		(ingestor as any).matcher = workingMatcher;

		// Retrying ingest should now succeed for block 1
		const retriedStep = await ingestor.syncStep();
		expect(retriedStep).toBe(1);
		expect(db.getBlockByHeight(1)).not.toBeNull();
		expect(db.getTweaksByHeight(1).length).toBeGreaterThan(0);
		expect(db.getTipBlock()?.height).toBe(1);

		db.close();
	});

	it("aborts reorg resolution and does not roll back to genesis if RPC fails during reorg", async () => {
		const db = createDatabase(":memory:");
		const mockRpc = new MockElementsRpcClient();
		const status = new NodeStatus();
		const mempoolCache = new MempoolTweakCache();

		// Create chain of 5 blocks
		let prevHash = "";
		for (let h = 0; h <= 5; h++) {
			const b = makeBlock(h, prevHash, "chainA");
			mockRpc.addBlock(b);
			db.insertBlock({
				height: h,
				hash: b.hash,
				prevHash: b.previousblockhash ?? "",
				timestamp: b.time,
			});
			prevHash = b.hash;
		}

		// Tip in DB is 5
		expect(db.getTipBlock()?.height).toBe(5);

		// Now simulate RPC returning a conflicting block at tip (height 5), triggering reorg detection
		const conflictingBlock5 = makeBlock(5, makeBlock(4, "", "chainB").hash, "chainB");
		mockRpc.addBlock(conflictingBlock5);

		// But during reorg ancestor search, RPC experiences network failure on height 4
		const originalGetBlockHash = mockRpc.getBlockHash.bind(mockRpc);
		mockRpc.getBlockHash = async (h: number) => {
			if (h === 4) {
				throw new Error("RPC network timeout");
			}
			return originalGetBlockHash(h);
		};

		const ingestor = new ChainIngestor(mockRpc, db, status, mempoolCache);

		// syncStep should detect tip reorg and attempt detectAndResolveReorg, which must abort
		await expect(ingestor.syncStep()).rejects.toThrow(
			"Reorg resolution aborted at height 4: RPC unavailable",
		);

		// Verify database was NOT wiped or rolled back to genesis!
		for (let h = 0; h <= 5; h++) {
			expect(db.getBlockByHeight(h)).not.toBeNull();
		}
		expect(db.getTipBlock()?.height).toBe(5);

		db.close();
	});

	it("aborts reorg if no common ancestor is found within MAX_REORG_DEPTH without rolling back to genesis", async () => {
		const { detectAndResolveReorg } = await import("../src/ingest/reorg");
		const db = createDatabase(":memory:");
		const mockRpc = new MockElementsRpcClient();

		// Store blocks 0..20 in DB (chain A)
		let prev = "";
		for (let h = 0; h <= 20; h++) {
			const b = makeBlock(h, prev, "chainA");
			db.insertBlock({
				height: h,
				hash: b.hash,
				prevHash: b.previousblockhash ?? "",
				timestamp: b.time,
			});
			prev = b.hash;
		}

		// RPC has completely disjoint chain B
		let rpcPrev = "";
		for (let h = 0; h <= 20; h++) {
			const b = makeBlock(h, rpcPrev, "chainB");
			mockRpc.addBlock(b);
			rpcPrev = b.hash;
		}

		// With maxReorgDepth = 5, search from height 19 down to 15 will find no common ancestor
		await expect(detectAndResolveReorg(20, mockRpc, db, 5)).rejects.toThrow(
			/No common ancestor within stored range/,
		);

		// Verify all blocks 0..20 are still intact in DB (not rolled back to 0)
		for (let h = 0; h <= 20; h++) {
			expect(db.getBlockByHeight(h)).not.toBeNull();
		}

		db.close();
	});
});
