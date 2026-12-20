import { beforeEach, describe, expect, it } from "bun:test";

import {
	computeInputsHash,
	computeOutputTweak,
	deriveLabeledSpendPublicKey,
	findSmallestOutpoint,
	toScalarBigInt,
} from "@humid/sp-core";
import { encodeRawElementsTransaction } from "@humid/sp-core/testing";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { ripemd160 } from "@noble/hashes/ripemd160.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { LocalKmsProvider } from "../src/accounts/kms";
import { defaultRateLimiter } from "../src/auth/rateLimiter";
import { defaultReplayCache } from "../src/auth/replayCache";
import { loadConfig } from "../src/config";
import { createDatabase } from "../src/db";
import type { ElementsBlock } from "../src/elements/types";
import { ChainIngestor } from "../src/ingest/ingestor";
import { NodeStatus } from "../src/ingest/nodeStatus";
import { AccountMatcher } from "../src/matcher/matcher";
import { SpendTracker } from "../src/matcher/spendTracker";
import { createServer } from "../src/server";
import { MempoolTweakCache } from "../src/tweaks/tweakCache";
import { computeAccountId, createSchnorrAuthHeaders } from "./support/auth";
import { MockElementsRpcClient } from "./support/elementsRpc";

function createTestKeys(seed: number) {
	const scanPriv = new Uint8Array(32);
	scanPriv[31] = seed;
	const scanPub = secp256k1.Point.fromPrivateKey(scanPriv).toRawBytes(true);

	const spendPriv = new Uint8Array(32);
	spendPriv[31] = seed + 1;
	const spendPub = secp256k1.Point.fromPrivateKey(spendPriv).toRawBytes(true);

	return {
		scanPriv,
		scanPrivHex: bytesToHex(scanPriv),
		scanPub,
		scanPubHex: bytesToHex(scanPub),
		spendPriv,
		spendPrivHex: bytesToHex(spendPriv),
		spendPub,
		spendPubHex: bytesToHex(spendPub),
	};
}

const DUMMY_DER_SIG = "30440220" + "11".repeat(32) + "0220" + "22".repeat(32) + "01";

function makeP2pkhScriptSig(pubkey: Uint8Array): string {
	return DUMMY_DER_SIG + bytesToHex(pubkey);
}

function createSpTxForRecipient({
	recipientScanPriv,
	recipientSpendPub,
	senderPub,
	txid,
	vin,
	outputs,
}: {
	recipientScanPriv: Uint8Array;
	recipientSpendPub: Uint8Array;
	senderPub: Uint8Array;
	txid: string;
	vin: Array<{
		txid: string;
		vout: number;
		isPegin?: boolean;
		isIssuance?: boolean;
		pubkey?: Uint8Array;
	}>;
	outputs: Array<{
		valueSats: bigint;
		k?: number;
		labelTweak?: bigint;
	}>;
}): { rawTxHex: string; rpcTx: any } {
	const allOutpoints = vin.map((v) => ({ txid: v.txid, vout: v.vout }));
	const outpointL = findSmallestOutpoint(allOutpoints);

	const inputHash = computeInputsHash(outpointL, senderPub);
	const hashScalar = toScalarBigInt(inputHash);
	const senderPoint = secp256k1.Point.fromHex(senderPub);
	const tweakPoint = senderPoint.multiply(hashScalar);
	const bScanScalar = toScalarBigInt(recipientScanPriv);
	const S = tweakPoint.multiply(bScanScalar).toRawBytes(true);

	const voutList: Array<{ scriptPubKeyHex: string; valueSats: bigint }> = [];
	const rpcVout: any[] = [];

	for (let i = 0; i < outputs.length; i++) {
		const out = outputs[i]!;
		const k = out.k ?? 0;
		const tk = computeOutputTweak(S, k);
		const tkPoint = secp256k1.Point.BASE.multiply(tk);

		const baseSpendPoint = out.labelTweak
			? secp256k1.Point.fromHex(deriveLabeledSpendPublicKey(recipientSpendPub, out.labelTweak))
			: secp256k1.Point.fromHex(recipientSpendPub);
		const Pk = baseSpendPoint.add(tkPoint);
		const xOnly = Pk.toRawBytes(true).slice(1);
		const spk = "5120" + bytesToHex(xOnly);

		voutList.push({
			scriptPubKeyHex: spk,
			valueSats: out.valueSats,
		});

		rpcVout.push({
			n: i,
			scriptPubKey: { hex: spk, type: "v1_p2tr" },
			value: Number(out.valueSats),
		});
	}

	const rawVin = vin.map((v) => ({
		isIssuance: v.isIssuance,
		isPegin: v.isPegin,
		scriptSig: v.pubkey ? makeP2pkhScriptSig(v.pubkey) : undefined,
		txid: v.txid,
		vout: v.vout,
	}));

	const { rawHex: rawTxHex } = encodeRawElementsTransaction({
		vin: rawVin,
		vout: voutList,
	});

	const rpcTx = {
		hex: rawTxHex,
		locktime: 0,
		txid,
		version: 2,
		vin: vin.map((v) => ({
			is_issuance: Boolean(v.isIssuance),
			is_pegin: Boolean(v.isPegin),
			prevout: v.pubkey
				? {
						scriptPubKey: {
							hex: "76a914" + bytesToHex(ripemd160(sha256(v.pubkey))) + "88ac",
							type: "p2pkh",
						},
						value: 1000000,
					}
				: undefined,
			scriptSig: v.pubkey ? { hex: makeP2pkhScriptSig(v.pubkey) } : undefined,
			txid: v.txid,
			vout: v.vout,
		})),
		vout: rpcVout,
	};

	return { rawTxHex, rpcTx };
}

function makeElementsBlock(
	height: number,
	prevHash: string,
	txs: any[],
	hashSuffix = "main",
): ElementsBlock {
	return {
		confirmations: 1,
		hash: `hash_${height}_${hashSuffix}`.padStart(64, "0"),
		height,
		merkleroot: "0".repeat(64),
		previousblockhash: height === 0 ? "" : prevHash,
		size: 500,
		time: 1700000000 + height * 60,
		tx: txs,
		version: 1,
	};
}

describe("Scan Node Service Regtest E2E Integration", () => {
	const network = "liquid-testnet";
	const alice = createTestKeys(0x10);
	const bob = createTestKeys(0x20);
	const bobAccountId = computeAccountId(network, bob.scanPubHex);

	let db: ReturnType<typeof createDatabase>;
	let kms: LocalKmsProvider;
	let status: NodeStatus;
	let rpcClient: MockElementsRpcClient;
	let matcher: AccountMatcher;
	let spendTracker: SpendTracker;
	let ingestor: ChainIngestor;
	let mempoolCache: MempoolTweakCache;
	let serverApp: ReturnType<typeof createServer>;

	beforeEach(() => {
		defaultRateLimiter.clear();
		defaultReplayCache.clear();

		db = createDatabase(":memory:");
		kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		status = new NodeStatus();
		rpcClient = new MockElementsRpcClient();
		mempoolCache = new MempoolTweakCache();

		matcher = new AccountMatcher(db, kms);
		spendTracker = new SpendTracker(db);

		ingestor = new ChainIngestor(rpcClient, db, status, mempoolCache, {
			matcher,
			spendTracker,
			startHeight: 0,
		});

		const config = loadConfig({ network });
		serverApp = createServer({
			config,
			db,
			kms,
			status,
			rpcClient,
		});
	});

	it("completes full node lifecycle: registration, ingest, match, spend tracking, and delivery", async () => {
		// 1. Genesis block (height 0)
		const genesis = makeElementsBlock(0, "", [], "gen");
		rpcClient.addBlock(genesis);
		await ingestor.syncToTip();

		// 2. Register Bob via authenticated PUT /v1/accounts/:id
		const regBodyStr = JSON.stringify({
			birthdayHeight: 0,
			labelIndices: [0, 1],
			network,
			scanPriv: bob.scanPrivHex,
			spendPub: bob.spendPubHex,
		});
		const regPath = `/v1/accounts/${bobAccountId}`;
		const regHeaders = createSchnorrAuthHeaders({
			body: regBodyStr,
			method: "PUT",
			network,
			path: regPath,
			scanPrivHex: bob.scanPrivHex,
		});

		const regReq = new Request(`http://localhost:3000${regPath}`, {
			body: regBodyStr,
			headers: { "Content-Type": "application/json", ...regHeaders },
			method: "PUT",
		});
		const regRes = await serverApp.fetch(regReq);
		expect(regRes.status).toBe(201);
		const regJson = await regRes.json();
		expect(regJson.accountId).toBe(bobAccountId);
		expect(regJson.state).toBe("live");

		// 3. Sender creates Silent Payment transaction with 2 outputs (k=0 and k=1)
		const txid1 = "11".repeat(32);
		const { rpcTx: rpcTx1 } = createSpTxForRecipient({
			outputs: [
				{ k: 0, valueSats: 600000n },
				{ k: 1, valueSats: 300000n },
			],
			recipientScanPriv: bob.scanPriv,
			recipientSpendPub: bob.spendPub,
			senderPub: alice.scanPub,
			txid: txid1,
			vin: [{ pubkey: alice.scanPub, txid: "00".repeat(32), vout: 0 }],
		});

		// 4. Ingest Block 1 containing tx1
		const block1 = makeElementsBlock(1, genesis.hash, [rpcTx1], "blk1");
		rpcClient.addBlock(block1);
		await ingestor.syncToTip();

		expect(db.getTipBlock()?.height).toBe(1);

		// 5. Query delivery API: GET /v1/accounts/:id/events?since=0
		const eventsPath = `/v1/accounts/${bobAccountId}/events?since=0&limit=10`;
		const eventsHeaders = createSchnorrAuthHeaders({
			method: "GET",
			network,
			path: eventsPath,
			scanPrivHex: bob.scanPrivHex,
		});
		const eventsReq = new Request(`http://localhost:3000${eventsPath}`, {
			headers: eventsHeaders,
			method: "GET",
		});
		const eventsRes = await serverApp.fetch(eventsReq);
		expect(eventsRes.status).toBe(200);
		const eventsJson = await eventsRes.json();

		// Both outputs detected; the transaction itself is not sent (clients take it from Esplora)
		expect(eventsJson.events).toHaveLength(2);
		expect(eventsJson.events[0].txid).toBe(txid1);
		expect(eventsJson.events[0].vout).toBe(0);
		expect(eventsJson.events[0]).not.toHaveProperty("rawTxHex");
		expect(eventsJson.events[1].vout).toBe(1);

		// 6. Spend output 0 in a sweep transaction
		const sweepTxid = "99".repeat(32);
		const sweepTx = {
			hex: encodeRawElementsTransaction({
				vin: [{ txid: txid1, vout: 0 }],
				vout: [{ scriptPubKeyHex: "5120" + "ee".repeat(32), valueSats: 590000n }],
			}).rawHex,
			locktime: 0,
			txid: sweepTxid,
			version: 2,
			vin: [
				{
					txid: txid1,
					vout: 0,
					prevout: {
						value: 600000,
						scriptPubKey: {
							hex: rpcTx1.vout[0].scriptPubKey.hex,
							type: "v1_p2tr",
						},
					},
					txinwitness: ["40".repeat(32)],
				},
			],
			vout: [{ n: 0, scriptPubKey: { hex: "5120" + "ee".repeat(32) }, value: 590000 }],
		};

		// Mine block 2 with sweep tx
		const block2 = makeElementsBlock(2, block1.hash, [sweepTx], "blk2");
		rpcClient.addBlock(block2);
		await ingestor.syncToTip();

		// 7. Query events again with since=2: receives "spent" event
		const nextSeq = eventsJson.nextSeq;
		const spentEventsPath = `/v1/accounts/${bobAccountId}/events?since=${nextSeq}&limit=10`;
		const spentHeaders = createSchnorrAuthHeaders({
			method: "GET",
			network,
			path: spentEventsPath,
			scanPrivHex: bob.scanPrivHex,
		});
		const spentReq = new Request(`http://localhost:3000${spentEventsPath}`, {
			headers: spentHeaders,
			method: "GET",
		});
		const spentRes = await serverApp.fetch(spentReq);
		expect(spentRes.status).toBe(200);
		const spentJson = await spentRes.json();

		expect(spentJson.events).toHaveLength(1);
		expect(spentJson.events[0].type).toBe("spent");
		expect(spentJson.events[0].txid).toBe(txid1);
		expect(spentJson.events[0].vout).toBe(0);
		expect(spentJson.events[0].spentInTxid).toBe(sweepTxid);
	});

	describe("mempool payments", () => {
		const txid = "22".repeat(32);

		/** Genesis, Bob registered, and a payment to Bob sitting in the mempool. */
		async function seedMempoolPayment() {
			const genesis = makeElementsBlock(0, "", [], "gen");
			rpcClient.addBlock(genesis);
			await ingestor.syncToTip();

			const body = JSON.stringify({
				birthdayHeight: 0,
				labelIndices: [],
				network,
				scanPriv: bob.scanPrivHex,
				spendPub: bob.spendPubHex,
			});
			const path = `/v1/accounts/${bobAccountId}`;
			const headers = createSchnorrAuthHeaders({
				body,
				method: "PUT",
				network,
				path,
				scanPrivHex: bob.scanPrivHex,
			});
			const res = await serverApp.fetch(
				new Request(`http://localhost:3000${path}`, {
					body,
					headers: { "Content-Type": "application/json", ...headers },
					method: "PUT",
				}),
			);
			expect(res.status).toBe(201);

			const { rpcTx } = createSpTxForRecipient({
				outputs: [{ k: 0, valueSats: 500000n }],
				recipientScanPriv: bob.scanPriv,
				recipientSpendPub: bob.spendPub,
				senderPub: alice.scanPub,
				txid,
				vin: [{ pubkey: alice.scanPub, txid: "00".repeat(32), vout: 0 }],
			});
			rpcClient.addMempoolTx(txid, rpcTx);
			await ingestor.syncMempool();
			expect(db.findOutput(bobAccountId, txid, 0)?.blockHeight).toBeNull();
			return { genesis, rpcTx };
		}

		const eventTypes = () => db.getEventsSince(bobAccountId, 0, 10).map((e) => e.type);

		it("drops a payment that leaves the mempool without being mined", async () => {
			await seedMempoolPayment();

			rpcClient.evictTransaction(txid);
			await ingestor.syncMempool();

			expect(db.findOutput(bobAccountId, txid, 0)).toBeNull();
			expect(eventTypes()).toEqual(["found", "dropped"]);
		});

		it("keeps a payment mined in a block the node has not ingested yet", async () => {
			const { genesis, rpcTx } = await seedMempoolPayment();

			rpcClient.removeMempoolTx(txid);
			rpcClient.addBlock(makeElementsBlock(1, genesis.hash, [rpcTx], "blk1"));
			await ingestor.syncMempool();

			expect(db.findOutput(bobAccountId, txid, 0)).not.toBeNull();
			await ingestor.syncToTip();
			expect(db.findOutput(bobAccountId, txid, 0)?.blockHeight).toBe(1);
			expect(eventTypes()).toEqual(["found", "confirmed"]);
		});

		it("reports a mempool spend once while its transaction is retried", async () => {
			await seedMempoolPayment();
			const spendTxid = "33".repeat(32);
			rpcClient.addMempoolTx(spendTxid, {
				txid: spendTxid,
				vin: [{ txid, vout: 0 }],
				vout: [{ n: 0, scriptPubKey: { hex: `5120${"44".repeat(32)}` } }],
			} as never);
			// The rest of the transaction's processing keeps failing, so it is fetched again each sync.
			const addTx = mempoolCache.addMempoolTx.bind(mempoolCache);
			mempoolCache.addMempoolTx = (tx) => {
				if (tx.txid === spendTxid) throw new Error("tweak failed");
				return addTx(tx);
			};

			await ingestor.syncMempool();
			await ingestor.syncMempool();

			expect(eventTypes()).toEqual(["found", "spent"]);
		});

		it("matches a dropped payment again when it is re-broadcast", async () => {
			const { rpcTx } = await seedMempoolPayment();
			rpcClient.evictTransaction(txid);
			await ingestor.syncMempool();

			rpcClient.addMempoolTx(txid, rpcTx);
			await ingestor.syncMempool();

			expect(db.findOutput(bobAccountId, txid, 0)).not.toBeNull();
			expect(eventTypes()).toEqual(["found", "dropped", "found"]);
		});
	});

	it("reflects CORS origin header for extension schemes", async () => {
		const req = new Request("http://localhost:3000/v1/info", {
			headers: {
				Origin: "chrome-extension://abcdefghijklmnopqrstuvwxyz123456",
			},
			method: "OPTIONS",
		});
		const res = await serverApp.fetch(req);
		expect(res.status).toBe(204);
		expect(res.headers.get("Access-Control-Allow-Origin")).toBe(
			"chrome-extension://abcdefghijklmnopqrstuvwxyz123456",
		);
		expect(res.headers.get("Vary")).toBe("Origin");

		// Firefox extension scheme
		const mozReq = new Request("http://localhost:3000/v1/info", {
			headers: {
				Origin: "moz-extension://12345678-1234-1234-1234-123456789abc",
			},
			method: "OPTIONS",
		});
		const mozRes = await serverApp.fetch(mozReq);
		expect(mozRes.status).toBe(204);
		expect(mozRes.headers.get("Access-Control-Allow-Origin")).toBe(
			"moz-extension://12345678-1234-1234-1234-123456789abc",
		);

		// Localhost development origin
		const localReq = new Request("http://localhost:3000/v1/info", {
			headers: {
				Origin: "http://localhost:3000",
			},
			method: "OPTIONS",
		});
		const localRes = await serverApp.fetch(localReq);
		expect(localRes.status).toBe(204);
		expect(localRes.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
	});

	it("strictly rejects untrusted web origins and does not reflect CORS headers", async () => {
		const evilOrigin = "https://malicious-phishing-attacker.example.com";
		const optionsReq = new Request("http://localhost:3000/v1/info", {
			headers: {
				Origin: evilOrigin,
			},
			method: "OPTIONS",
		});
		const optionsRes = await serverApp.fetch(optionsReq);
		expect(optionsRes.status).toBe(403);
		expect(optionsRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

		const getReq = new Request("http://localhost:3000/v1/info", {
			headers: {
				Origin: evilOrigin,
			},
			method: "GET",
		});
		const getRes = await serverApp.fetch(getReq);
		expect(getRes.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});
});
