import { describe, expect, test } from "bun:test";

import {
	computeInputsHash,
	computeOutputTweak,
	findSmallestOutpoint,
	matchTxForRecipient,
	toScalarBigInt,
} from "@humid/sp-core";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { ripemd160 } from "@noble/hashes/ripemd160.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

import { type IndexedBlock, indexBlock } from "../src/blockIndex";
import type { ElementsRpcTx } from "../src/elements/types";
import { Ingestor } from "../src/ingestor";
import { type MempoolTx, MempoolIndex } from "../src/mempool";
import {
	clientIp,
	createHandler,
	MAX_BLOCKS_PER_REQUEST,
	namesEtag,
	RateLimiter,
} from "../src/server";
import { BlockStore } from "../src/store";
import { MockElementsRpc } from "./mockElementsRpc";

const TESTNET_LBTC = "144c654344aa716d6f3abcc1ca90e5641e4e2a7f633bc09fe3baf64585819a49";

function key(last: number) {
	const privateKey = new Uint8Array(32);
	privateKey[31] = last;
	return { privateKey, publicKey: secp256k1.getPublicKey(privateKey, true) };
}

const scan = key(0x11);
const spend = key(0x22);

/** A transaction paying the recipient above at output 1, from a P2WPKH input of key `nonce`. */
function paymentTx(nonce: number) {
	const input = key(nonce);
	const prevTxid = nonce.toString(16).padStart(64, "a");
	const inputHash = computeInputsHash(
		findSmallestOutpoint([{ txid: prevTxid, vout: 0 }]),
		input.publicKey,
	);
	const S = secp256k1.Point.fromHex(input.publicKey)
		.multiply(toScalarBigInt(inputHash))
		.multiply(toScalarBigInt(scan.privateKey))
		.toRawBytes(true);
	const P0 = secp256k1.Point.fromHex(spend.publicKey).add(
		secp256k1.Point.BASE.multiply(computeOutputTweak(S, 0)),
	);
	const xonly = bytesToHex(P0.toRawBytes(true).slice(1));
	const tx: ElementsRpcTx = {
		txid: nonce.toString(16).padStart(64, "b"),
		vin: [
			{
				txid: prevTxid,
				vout: 0,
				txinwitness: ["30".repeat(70), bytesToHex(input.publicKey)],
				prevout: {
					scriptPubKey: { hex: "0014" + bytesToHex(ripemd160(sha256(input.publicKey))) },
				},
			},
		],
		vout: [
			{ n: 0, scriptPubKey: { hex: "0014" + "55".repeat(20) } },
			{ n: 1, scriptPubKey: { hex: "5120" + xonly } },
			{ n: 2, value: 0.0000025, asset: TESTNET_LBTC, scriptPubKey: { hex: "" } },
		],
	};
	return { tx, xonly };
}

/** A transaction spending the Taproot output `txid:vout`. */
function taprootSpend(txid: string, vout: number): ElementsRpcTx {
	return {
		txid: "d".repeat(63) + vout.toString(16),
		vin: [
			{
				txid,
				vout,
				txinwitness: ["aa".repeat(64)],
				prevout: { scriptPubKey: { hex: "5120" + "77".repeat(32) } },
			},
		],
		vout: [
			{ n: 0, scriptPubKey: { hex: "0014" + "55".repeat(20) } },
			{ n: 1, value: 0.00000031, asset: TESTNET_LBTC, scriptPubKey: { hex: "" } },
		],
	};
}

describe("indexBlock", () => {
	test("serves a tweak the recipient finds its output with", () => {
		const { tx, xonly } = paymentTx(7);
		const block = indexBlock(
			{ hash: "h".padStart(64, "0"), height: 5, previousblockhash: "p", time: 1, tx: [tx] },
			TESTNET_LBTC,
		);
		expect(block.txs).toHaveLength(1);
		const [indexed] = block.txs;
		expect(indexed!.outs).toEqual([[1, xonly]]);

		// The wallet's view: the outputs the server lists, and the tweak.
		const matches = matchTxForRecipient(
			{
				txid: indexed!.txid,
				vin: [],
				vout: indexed!.outs.map(([n, x]) => ({ outputIndex: n, scriptPubKey: "5120" + x })),
			},
			hexToBytes(indexed!.tweak),
			scan.privateKey,
			spend.publicKey,
		);
		expect(matches.map((m) => m.outputIndex)).toEqual([1]);
		expect(block.spends).toEqual([]);
	});

	test("lists Taproot spends with their fee, and skips other inputs", () => {
		const spendTx = taprootSpend("e".repeat(64), 3);
		const block = indexBlock(
			{ hash: "x", height: 9, time: 1, tx: [spendTx, paymentTx(8).tx] },
			TESTNET_LBTC,
		);
		expect(block.spends).toEqual([["e".repeat(64), 3, spendTx.txid, "31"]]);
	});

	test("refuses a block whose input lacks its prevout", () => {
		const { tx } = paymentTx(9);
		delete tx.vin[0]!.prevout;
		expect(() => indexBlock({ hash: "x", height: 1, time: 1, tx: [tx] })).toThrow(/prevout/);
	});

	test("leaves out a transaction without a Taproot output, and peg-in inputs", () => {
		const { tx } = paymentTx(10);
		tx.vout = tx.vout.filter((o) => !o.scriptPubKey.hex.startsWith("5120"));
		const pegin = taprootSpend("f".repeat(64), 0);
		pegin.vin[0] = { txid: "f".repeat(64), vout: 0, is_pegin: true };
		const block = indexBlock({ hash: "x", height: 1, time: 1, tx: [tx, pegin] });
		expect(block.txs).toEqual([]);
		expect(block.spends).toEqual([]);
	});
});

function setup(tip: number, startHeight = 0) {
	const rpc = new MockElementsRpc();
	rpc.build(0, tip, (h) => (h % 3 === 0 ? [paymentTx(h + 1).tx] : []));
	const store = new BlockStore(":memory:");
	const ingestor = new Ingestor(rpc, store, {
		network: "testnet",
		startHeight,
		batchSize: 7,
		concurrency: 3,
	});
	return { ingestor, rpc, store };
}

async function syncAll(ingestor: Ingestor) {
	for (let i = 0; i < 100; i++) {
		await ingestor.syncStep();
		if (ingestor.synced) return;
	}
	throw new Error("Never synced");
}

describe("Ingestor", () => {
	test("indexes from the start height to the tip", async () => {
		const { ingestor, store } = setup(30, 10);
		await syncAll(ingestor);
		expect(store.lowest()).toBe(10);
		expect(store.tip()?.height).toBe(30);
		const blocks = store.range(10, 30).map((b) => JSON.parse(b) as IndexedBlock);
		expect(blocks.map((b) => b.height)).toEqual(Array.from({ length: 21 }, (_, i) => 10 + i));
		expect(blocks.filter((b) => b.txs.length > 0).map((b) => b.height)).toEqual([
			12, 15, 18, 21, 24, 27, 30,
		]);
		for (const [i, b] of blocks.entries()) {
			if (i > 0) expect(b.prev).toBe(blocks[i - 1]!.hash);
		}
	});

	test("rolls back the blocks a reorg replaced and indexes the new ones", async () => {
		const { ingestor, rpc, store } = setup(20);
		await syncAll(ingestor);
		rpc.build(17, 22, () => [], "f");
		await syncAll(ingestor);
		expect(store.tip()).toEqual({ height: 22, hash: "f22".padStart(64, "0") });
		expect(store.hashAt(16)).toBe("16".padStart(64, "0"));
		expect(store.hashAt(17)).toBe("f17".padStart(64, "0"));
	});

	test("follows a chain that got shorter", async () => {
		const { ingestor, rpc, store } = setup(20);
		await syncAll(ingestor);
		rpc.build(19, 19, () => [], "g");
		await syncAll(ingestor);
		expect(store.tip()).toEqual({ height: 19, hash: "g19".padStart(64, "0") });
	});

	test("refuses an elementsd on another network", async () => {
		const { ingestor, rpc } = setup(5);
		rpc.chain = "liquidv1";
		await expect(ingestor.syncStep()).rejects.toThrow(/liquidv1/);
	});
});

describe("HTTP API", () => {
	async function api(tip = 40) {
		const { ingestor, store } = setup(tip, 5);
		await syncAll(ingestor);
		const handle = createHandler(store, { network: "testnet", requestsPerMinute: 0 });
		return (path: string) => handle(new Request(`http://server${path}`), "1.2.3.4");
	}

	test("/v1/info names the network and the indexed range", async () => {
		const get = await api();
		const res = get("/v1/info");
		expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(await res.json()).toEqual({
			network: "testnet",
			startHeight: 5,
			tip: { height: 40, hash: "40".padStart(64, "0") },
		});
	});

	test("/v1/blocks returns the range in height order", async () => {
		const get = await api();
		const res = get("/v1/blocks/6/20");
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toContain("max-age");
		const { blocks } = (await res.json()) as { blocks: IndexedBlock[] };
		expect(blocks.map((b) => b.height)).toEqual(Array.from({ length: 15 }, (_, i) => 6 + i));
		expect(get("/v1/blocks/35/40").headers.get("Cache-Control")).toBe("no-store");
	});

	test("/v1/blocks refuses ranges outside the index or too long", async () => {
		const get = await api();
		expect(get("/v1/blocks/4/10").status).toBe(404);
		expect(get("/v1/blocks/30/41").status).toBe(404);
		expect(get("/v1/blocks/10/9").status).toBe(400);
		expect(get(`/v1/blocks/0/${MAX_BLOCKS_PER_REQUEST}`).status).toBe(400);
		expect(get("/v1/blocks/x/9").status).toBe(404);
	});

	test("a client over its rate gets 429", () => {
		const limiter = new RateLimiter(2);
		expect(limiter.allow("a", 0)).toBe(true);
		expect(limiter.allow("a", 0)).toBe(true);
		expect(limiter.allow("a", 0)).toBe(false);
		expect(limiter.allow("b", 0)).toBe(true);
		expect(limiter.allow("a", 30_000)).toBe(true);
	});
});

describe("MempoolIndex", () => {
	/** The P2WPKH output `paymentTx(nonce)` spends, mined. */
	function parentOf(nonce: number): ElementsRpcTx {
		const { tx } = paymentTx(nonce);
		return {
			txid: tx.vin[0]!.txid!,
			vin: [
				{
					txid: "e".repeat(64),
					vout: 0,
					prevout: { scriptPubKey: { hex: "0014" + "66".repeat(20) } },
				},
			],
			vout: [{ n: 0, scriptPubKey: tx.vin[0]!.prevout!.scriptPubKey! }],
		};
	}

	function served(index: MempoolIndex) {
		return JSON.parse(index.json()!) as { txs: MempoolTx[]; truncated: boolean };
	}

	test("serves a payment with its tweak, outputs and serialization, and Taproot spends", async () => {
		const rpc = new MockElementsRpc();
		const { tx, xonly } = paymentTx(9);
		const taprootParent: ElementsRpcTx = {
			txid: "f".repeat(64),
			vin: [],
			vout: [{ n: 3, scriptPubKey: { hex: "5120" + "77".repeat(32) } }],
		};
		const spendTx = taprootSpend(taprootParent.txid, 3);
		const plain: ElementsRpcTx = {
			txid: "1".repeat(64),
			vin: [{ txid: parentOf(9).txid, vout: 0 }],
			vout: [{ n: 0, scriptPubKey: { hex: "0014" + "55".repeat(20) } }],
		};
		rpc.mined = [parentOf(9), taprootParent];
		rpc.mempool = [tx, spendTx, plain];
		const index = new MempoolIndex(rpc, { policyAsset: TESTNET_LBTC });

		expect(index.json()).toBeNull();
		await index.syncStep();

		const { txs, truncated } = served(index);
		expect(truncated).toBe(false);
		expect(txs.map((t) => t.txid)).toEqual([tx.txid, spendTx.txid]);
		const [payment, spent] = txs;
		expect(payment!.outs).toEqual([[1, xonly]]);
		expect(payment!.hex).toBe(`0200${tx.txid}`);
		expect(spent!.tweak).toBeNull();
		expect(spent!.spends).toEqual([[taprootParent.txid, 3]]);

		// The wallet's view: the tweak finds the output.
		const matches = matchTxForRecipient(
			{ txid: payment!.txid, vin: [], vout: [{ outputIndex: 1, scriptPubKey: `5120${xonly}` }] },
			hexToBytes(payment!.tweak!),
			scan.privateKey,
			spend.publicKey,
		);
		expect(matches.map((m) => m.outputIndex)).toEqual([1]);
	});

	test("fetches a transaction once and forgets it when it leaves the mempool", async () => {
		const rpc = new MockElementsRpc();
		const { tx } = paymentTx(10);
		rpc.mined = [parentOf(10)];
		rpc.mempool = [tx];
		const index = new MempoolIndex(rpc);
		expect(await index.syncStep()).toBe(1);
		expect(await index.syncStep()).toBe(0);
		expect(served(index).txs).toHaveLength(1);

		rpc.mempool = [];
		await index.syncStep();
		expect(served(index).txs).toEqual([]);
	});

	test("a transaction whose parent is not found yet is retried, and the list says it is incomplete", async () => {
		const rpc = new MockElementsRpc();
		const { tx } = paymentTx(11);
		rpc.mempool = [tx];
		const index = new MempoolIndex(rpc);
		await index.syncStep();
		expect(served(index)).toEqual({ txs: [], truncated: true });

		rpc.mined = [parentOf(11)];
		await index.syncStep();
		expect(served(index).txs.map((t) => t.txid)).toEqual([tx.txid]);
		expect(served(index).truncated).toBe(false);
	});

	test("cuts the list at its size limits and says so", async () => {
		const rpc = new MockElementsRpc();
		const a = paymentTx(13);
		const b = paymentTx(14);
		rpc.mined = [parentOf(13), parentOf(14)];
		rpc.mempool = [a.tx, b.tx];

		const byCount = new MempoolIndex(rpc, { maxTxs: 1 });
		await byCount.syncStep();
		expect(served(byCount).txs.map((t) => t.txid)).toEqual([a.tx.txid]);
		expect(served(byCount).truncated).toBe(true);

		const whole = new MempoolIndex(rpc);
		await whole.syncStep();
		const firstBytes = JSON.stringify(served(whole).txs[0]).length;
		const byBytes = new MempoolIndex(rpc, { maxBytes: firstBytes + 10 });
		await byBytes.syncStep();
		expect(served(byBytes).txs.map((t) => t.txid)).toEqual([a.tx.txid]);
		expect(served(byBytes).truncated).toBe(true);

		rpc.mempool = [b.tx];
		await byBytes.syncStep();
		expect(served(byBytes)).toEqual({ txs: [served(whole).txs[1]!], truncated: false });
	});

	test("a parent still in the mempool gives its prevouts too", async () => {
		const rpc = new MockElementsRpc();
		const { tx } = paymentTx(12);
		rpc.mempool = [parentOf(12), tx];
		const index = new MempoolIndex(rpc);
		await index.syncStep();
		expect(served(index).txs.map((t) => t.txid)).toEqual([tx.txid]);
	});

	test("/v1/mempool answers 503 until the mempool is indexed", async () => {
		const rpc = new MockElementsRpc();
		const store = new BlockStore(":memory:");
		const index = new MempoolIndex(rpc);
		const handle = createHandler(store, { network: "testnet", requestsPerMinute: 0 }, index);
		const get = () => handle(new Request("http://server/v1/mempool"), "1.2.3.4");

		expect(get().status).toBe(503);
		await index.syncStep();
		const res = get();
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ txs: [], truncated: false });
		store.close();
	});

	test("/v1/mempool answers 304 while the list is the one the client has", async () => {
		const rpc = new MockElementsRpc();
		const store = new BlockStore(":memory:");
		const index = new MempoolIndex(rpc);
		const handle = createHandler(store, { network: "testnet", requestsPerMinute: 0 }, index);
		const get = (etag?: string) =>
			handle(
				new Request("http://server/v1/mempool", etag ? { headers: { "If-None-Match": etag } } : {}),
				"1.2.3.4",
			);
		await index.syncStep();
		const etag = get().headers.get("ETag")!;
		expect(etag).toMatch(/^"[0-9a-f]+-\d+"$/);

		await index.syncStep();
		const unchanged = get(etag);
		expect(unchanged.status).toBe(304);
		expect(unchanged.headers.get("ETag")).toBe(etag);
		expect(await unchanged.text()).toBe("");

		const { tx } = paymentTx(15);
		rpc.mined = [parentOf(15)];
		rpc.mempool = [tx];
		await index.syncStep();
		const changed = get(etag);
		expect(changed.status).toBe(200);
		expect(changed.headers.get("ETag")).not.toBe(etag);
		expect(((await changed.json()) as { txs: MempoolTx[] }).txs).toHaveLength(1);
		// Another process's tags never match, even at the same version.
		const restarted = new MempoolIndex(rpc);
		await restarted.syncStep();
		expect(restarted.etag()).not.toBe(index.etag());
		store.close();
	});
});

describe("namesEtag", () => {
	const tag = '"a1b2-7"';
	test("takes the tag back as a compressing proxy may have changed it", () => {
		expect(namesEtag(tag, tag)).toBe(true);
		expect(namesEtag('W/"a1b2-7"', tag)).toBe(true);
		expect(namesEtag('"a1b2-7-zstd"', tag)).toBe(true);
		expect(namesEtag('W/"a1b2-7-gzip"', tag)).toBe(true);
		expect(namesEtag('"x-1", "a1b2-7"', tag)).toBe(true);
	});
	test("refuses other versions", () => {
		expect(namesEtag(null, tag)).toBe(false);
		expect(namesEtag('"a1b2-70"', tag)).toBe(false);
		expect(namesEtag('"a1b2-8-zstd"', tag)).toBe(false);
	});
});

describe("clientIp", () => {
	const ask = (forwarded?: string) =>
		new Request("http://localhost/v1/info", {
			headers: forwarded ? { "X-Forwarded-For": forwarded } : {},
		});

	test("ignores the header when clients connect directly", () => {
		expect(clientIp(ask("1.1.1.1"), "9.9.9.9", 0)).toBe("9.9.9.9");
	});

	test("takes the entry the outermost trusted proxy added, not what the client sent", () => {
		expect(clientIp(ask("6.6.6.6, 1.1.1.1"), "172.18.0.2", 1)).toBe("1.1.1.1");
		expect(clientIp(ask("6.6.6.6, 1.1.1.1, 10.0.0.1"), "172.18.0.2", 2)).toBe("1.1.1.1");
		expect(clientIp(ask(), "172.18.0.2", 1)).toBe("172.18.0.2");
	});
});
