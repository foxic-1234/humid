import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MissingPrevoutError, toP2wpkhScriptPubKeyHex } from "@humid/sp-core";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { createDatabase } from "../src/db";
import type { ElementsBlock, ElementsRpcTx } from "../src/elements/types";
import { ChainIngestor } from "../src/ingest/ingestor";
import { NodeStatus } from "../src/ingest/nodeStatus";
import { MempoolTweakCache } from "../src/tweaks/tweakCache";
import { computeBlockTweaks, computeTransactionTweak } from "../src/tweaks/tweakCalculator";
import { MockElementsRpcClient } from "./support/elementsRpc";

function makeTaprootTx(txid: string): ElementsRpcTx {
	// Key-pair for sender
	const privkey = new Uint8Array(32);
	privkey[31] = 1;
	const pubkey = secp256k1.Point.fromPrivateKey(privkey).toRawBytes(true);

	return {
		txid,
		version: 2,
		locktime: 0,
		vin: [
			{
				txid: "01".repeat(32),
				vout: 0,
				prevout: {
					value: 100000,
					scriptPubKey: {
						hex: toP2wpkhScriptPubKeyHex(pubkey), // P2WPKH
						type: "v0_p2wpkh",
					},
				},
				txinwitness: ["", bytesToHex(pubkey)],
			},
		],
		vout: [
			{
				n: 0,
				value: 90000,
				scriptPubKey: {
					hex: `5120${"bb".repeat(32)}`, // Taproot output
					type: "v1_p2tr",
				},
			},
		],
	};
}

describe("Tweak Calculation & Cache", () => {
	it("computes tweak for a transaction with Taproot output", () => {
		const tx = makeTaprootTx("tx_test_12345");
		const tweakRecord = computeTransactionTweak(tx, 100);

		expect(tweakRecord).not.toBeNull();
		expect(tweakRecord?.txid).toBe("tx_test_12345");
		expect(tweakRecord?.blockHeight).toBe(100);
		expect(tweakRecord?.tweak).toHaveLength(66); // 33-byte compressed pubkey hex
		expect(tweakRecord?.outpointL).toHaveLength(72); // 36-byte serialized outpoint hex
	});

	it("returns null for a transaction without Taproot output", () => {
		const tx = makeTaprootTx("tx_non_taproot");
		// Replace output with legacy/P2WPKH output
		tx.vout[0]!.scriptPubKey = {
			hex: `0014${"cc".repeat(20)}`,
			type: "v0_p2wpkh",
		};

		const tweakRecord = computeTransactionTweak(tx, 100);
		expect(tweakRecord).toBeNull();
	});

	it("ingests tweaks into tx_tweaks table and removes them during reorg rollback", async () => {
		const db = createDatabase(":memory:");
		const mockRpc = new MockElementsRpcClient();
		const status = new NodeStatus();
		const mempoolCache = new MempoolTweakCache();

		const txBlock1 = makeTaprootTx("tx_in_block_1");
		const block1: ElementsBlock = {
			height: 1,
			hash: "01".repeat(32),
			previousblockhash: "00".repeat(32),
			confirmations: 1,
			size: 300,
			version: 1,
			merkleroot: "0".repeat(64),
			tx: [txBlock1],
			time: 1700000060,
		};

		// Genesis block
		mockRpc.addBlock({
			height: 0,
			hash: "00".repeat(32),
			previousblockhash: "",
			confirmations: 2,
			size: 100,
			version: 1,
			merkleroot: "0".repeat(64),
			tx: [],
			time: 1700000000,
		});
		mockRpc.addBlock(block1);

		const ingestor = new ChainIngestor(mockRpc, db, status, mempoolCache);
		await ingestor.syncToTip();

		// Check tweak was saved in DB
		const tweaksHeight1 = db.getTweaksByHeight(1);
		expect(tweaksHeight1).toHaveLength(1);
		expect(tweaksHeight1[0]?.txid).toBe("tx_in_block_1");

		// Now simulate reorg replacing block 1 with block 1'
		const block1Prime: ElementsBlock = {
			height: 1,
			hash: "ff".repeat(32),
			previousblockhash: "00".repeat(32),
			confirmations: 1,
			size: 100,
			version: 1,
			merkleroot: "0".repeat(64),
			tx: [], // empty of tweaks
			time: 1700000065,
		};
		mockRpc.setFork([block1Prime]);

		await ingestor.syncToTip();

		// Check that tweak from old block 1 was deleted
		const tweaksAfterReorg = db.getTweaksByHeight(1);
		expect(tweaksAfterReorg).toHaveLength(0);

		db.close();
	});

	it("manages mempool cache and promotes upon block confirmation", () => {
		const cache = new MempoolTweakCache();
		const tx = makeTaprootTx("mempool_tx_42");

		// Add to mempool
		const record = cache.addMempoolTx(tx);
		expect(record).not.toBeNull();
		expect(cache.size()).toBe(1);
		expect(cache.has("mempool_tx_42")).toBe(true);
		expect(cache.getMempoolTweak("mempool_tx_42")?.blockHeight).toBe(-1);

		// Promote upon block confirmation
		const promoted = cache.promoteMempoolTx("mempool_tx_42", 500);
		expect(promoted).not.toBeNull();
		expect(promoted?.blockHeight).toBe(500);
		expect(cache.size()).toBe(0);
	});

	it("computeBlockTweaks throws MissingPrevoutError when block tx lacks prevouts", () => {
		const blockWithMissingPrevout: ElementsBlock = {
			height: 1,
			hash: "01".repeat(32),
			previousblockhash: "00".repeat(32),
			confirmations: 1,
			size: 300,
			version: 1,
			merkleroot: "0".repeat(64),
			tx: [
				{
					txid: "tx_missing_prevout",
					version: 2,
					locktime: 0,
					vin: [
						{
							txid: "01".repeat(32),
							vout: 0,
							// prevout missing!
							txinwitness: ["", "02" + "33".repeat(32)],
						},
					],
					vout: [
						{
							n: 0,
							value: 90000,
							scriptPubKey: {
								hex: `5120${"bb".repeat(32)}`,
								type: "v1_p2tr",
							},
						},
					],
				},
			],
			time: 1700000060,
		};

		expect(() => computeBlockTweaks(blockWithMissingPrevout)).toThrow(MissingPrevoutError);
	});

	it("HttpElementsRpcClient.getBlock propagates error without fallback to verbosity 2", async () => {
		const { HttpElementsRpcClient } = await import("../src/elements/rpcClient");
		const rpc = new HttpElementsRpcClient({
			url: "http://127.0.0.1:19999",
			user: "user",
			pass: "pass",
			timeoutMs: 100,
		});

		const calledVerbosities: number[] = [];
		(rpc as any).call = async (method: string, params: any[]) => {
			if (method === "getblock") {
				calledVerbosities.push(params[1]);
				throw new Error("RPC timeout or error");
			}
		};

		await expect(rpc.getBlock("somehash", 3)).rejects.toThrow("RPC timeout or error");
		expect(calledVerbosities).toEqual([3]);
	});

	it("syncMempool resolves prevouts via getRawTransaction and computes mempool tweaks", async () => {
		const db = createDatabase(":memory:");
		const mockRpc = new MockElementsRpcClient();
		const status = new NodeStatus();
		const mempoolCache = new MempoolTweakCache();

		const privkey = new Uint8Array(32);
		privkey[31] = 1;
		const pubkey = secp256k1.Point.fromPrivateKey(privkey).toRawBytes(true);

		// Parent transaction providing the prevout
		const parentTxid = "01".repeat(32);
		const parentTx: ElementsRpcTx = {
			txid: parentTxid,
			version: 2,
			locktime: 0,
			vin: [],
			vout: [
				{
					n: 0,
					value: 100000,
					scriptPubKey: {
						hex: toP2wpkhScriptPubKeyHex(pubkey),
						type: "v0_p2wpkh",
					},
				},
			],
		};
		// Add parent to RPC
		mockRpc.addMempoolTx(parentTxid, parentTx);

		// Mempool transaction in Elements 23.x format (vin has NO prevout object!)
		const mempoolTxid = "mempool_no_prevout_tx";
		const mempoolTxNoPrevout: ElementsRpcTx = {
			txid: mempoolTxid,
			version: 2,
			locktime: 0,
			vin: [
				{
					txid: parentTxid,
					vout: 0,
					// prevout is UNDEFINED (Elements 23.x getrawtransaction behavior)
					txinwitness: ["", bytesToHex(pubkey)],
				},
			],
			vout: [
				{
					n: 0,
					value: 90000,
					scriptPubKey: {
						hex: `5120${"bb".repeat(32)}`,
						type: "v1_p2tr",
					},
				},
			],
		};
		mockRpc.addMempoolTx(mempoolTxid, mempoolTxNoPrevout);

		const ingestor = new ChainIngestor(mockRpc, db, status, mempoolCache);
		await ingestor.syncMempool();

		// Tweak should be successfully resolved and stored in mempool cache!
		expect(mempoolCache.has(mempoolTxid)).toBe(true);
		const tweakRec = mempoolCache.getMempoolTweak(mempoolTxid);
		expect(tweakRec).not.toBeNull();
		expect(tweakRec?.txid).toBe(mempoolTxid);
		expect(tweakRec?.tweak).toHaveLength(66);

		db.close();
	});

	it("reads elementsd's coinbase input, which has no txid, as one", () => {
		const coinbase = {
			...makeTaprootTx("c0".repeat(32)),
			vin: [{ coinbase: "0361ab2a" }],
		} as unknown as ElementsRpcTx;
		const payment = makeTaprootTx("c1".repeat(32));

		const tweaks = computeBlockTweaks({ tx: [coinbase, payment] } as ElementsBlock);

		expect(tweaks.map((t) => t.txid)).toEqual([payment.txid]);
	});

	it("stores the Taproot outputs of a transaction with its tweak", () => {
		const tx = makeTaprootTx("c2".repeat(32));
		tx.vout.unshift({ n: 1, value: 5, scriptPubKey: { hex: "0014" + "aa".repeat(20) } } as never);
		const db = createDatabase(":memory:");
		db.insertBlock({ hash: "h10", height: 10, prevHash: "h9", timestamp: 0 });
		db.insertTxTweaks([computeTransactionTweak(tx, 10)!]);

		expect(db.getTweaksByHeightRange(10, 10)[0]?.outs).toEqual([[0, "bb".repeat(32)]]);
	});

	it("keeps the tweaks of a database from before outputs were stored", () => {
		const dir = mkdtempSync(join(tmpdir(), "scan-node-"));
		const path = join(dir, "old.db");
		const old = new Database(path);
		old.run(`CREATE TABLE tx_tweaks (
			txid TEXT PRIMARY KEY, block_height INTEGER NOT NULL, tweak TEXT NOT NULL,
			outpoint_l TEXT NOT NULL
		)`);
		old.run("INSERT INTO tx_tweaks VALUES ('t1', 10, '02ab', 'o1')");
		old.close();

		const db = createDatabase(path);
		try {
			const [tweak] = db.getTweaksByHeightRange(10, 10);
			expect(tweak?.txid).toBe("t1");
			// Without outputs the backfill asks elementsd for the transaction, as it did before.
			expect(tweak?.outs).toBeUndefined();
		} finally {
			db.close();
			try {
				rmSync(dir, { force: true, recursive: true });
			} catch {
				// Windows may still hold the file; the temporary folder is cleaned up by the system.
			}
		}
	});
});
