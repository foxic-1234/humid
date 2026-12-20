import { describe, expect, it } from "bun:test";

import { encodeRawElementsTransaction } from "@humid/sp-core/testing";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { LocalKmsProvider } from "../src/accounts/kms";
import { loadConfig } from "../src/config";
import { createDatabase } from "../src/db";
import { handleGetEvents } from "../src/delivery/eventsRoute";
import { NodeStatus } from "../src/ingest/nodeStatus";
import { createServer } from "../src/server";
import { createSchnorrAuthHeaders } from "./support/auth";
import { MockElementsRpcClient } from "./support/elementsRpc";

describe("Delivery API", () => {
	it("paginates events with cursor and nextSeq idempotently", async () => {
		const db = createDatabase(":memory:");
		const accountId = "c1".repeat(32);

		// Seed 15 events
		const eventPayloads = [];
		for (let i = 1; i <= 15; i++) {
			eventPayloads.push({
				accountId,
				type: "found" as const,
				txid: `tx_${i}`,
				vout: 0,
				k: 0,
				labelIndex: null,
				blockHeight: 100 + i,
				blockHash: `hash_${100 + i}`,
				spentInTxid: null,
				createdAt: new Date().toISOString(),
			});
		}
		db.insertEvents(eventPayloads);

		// Page 1: since=0, limit=10
		const url1 = new URL(`http://localhost:3000/v1/accounts/${accountId}/events?since=0&limit=10`);
		const res1 = await handleGetEvents(accountId, url1, db);
		expect(res1.status).toBe(200);
		expect(res1.body.events).toHaveLength(10);
		expect(res1.body.hasMore).toBe(true);
		expect(res1.body.nextSeq).toBe(10);

		// Page 2: since=10, limit=10
		const url2 = new URL(`http://localhost:3000/v1/accounts/${accountId}/events?since=10&limit=10`);
		const res2 = await handleGetEvents(accountId, url2, db);
		expect(res2.status).toBe(200);
		expect(res2.body.events).toHaveLength(5);
		expect(res2.body.hasMore).toBe(false);
		expect(res2.body.nextSeq).toBe(15);

		// Idempotency: repeating Page 2 query returns same events
		const res2Repeat = await handleGetEvents(accountId, url2, db);
		expect(res2Repeat.body.events).toEqual(res2.body.events);
	});

	it("serves a found transaction and its parents from RPC", async () => {
		const db = createDatabase(":memory:");
		const rpc = new MockElementsRpcClient();
		const accountId = "c2".repeat(32);

		const parent = encodeRawElementsTransaction({
			vin: [{ isCoinbase: true, txid: "00".repeat(32), vout: 0 }],
			vout: [{ scriptPubKeyHex: "0014" + "11".repeat(20), valueSats: 1000n }],
		});
		const child = encodeRawElementsTransaction({
			vin: [{ txid: parent.txid, vout: 0, witness: ["", "02" + "22".repeat(32)] }],
			vout: [{ scriptPubKeyHex: "5120" + "33".repeat(32), valueSats: 900n }],
		});
		rpc.addMempoolTx(parent.txid, parent.rawHex);
		rpc.addMempoolTx(child.txid, child.rawHex);

		db.insertEvents([
			{
				accountId,
				type: "found",
				txid: child.txid,
				vout: 0,
				k: 0,
				labelIndex: null,
				blockHeight: 105,
				blockHash: "block_105",
				spentInTxid: null,
				createdAt: new Date().toISOString(),
			},
		]);

		const url = new URL(`http://localhost:3000/v1/accounts/${accountId}/events?since=0`);
		const res = await handleGetEvents(accountId, url, db, rpc);

		expect(res.status).toBe(200);
		expect(res.body.events[0].prevTxHexes).toEqual([parent.rawHex]);
		expect(res.body.events[0].txHex).toBe(child.rawHex);
	});

	it("serves the spending transaction with a spent event", async () => {
		const db = createDatabase(":memory:");
		const rpc = new MockElementsRpcClient();
		const accountId = "c3".repeat(32);
		const spend = encodeRawElementsTransaction({
			vin: [{ txid: "44".repeat(32), vout: 1, witness: ["55".repeat(64)] }],
			vout: [{ scriptPubKeyHex: "0014" + "66".repeat(20), valueSats: 800n }],
		});
		rpc.addMempoolTx(spend.txid, spend.rawHex);
		db.insertEvents([
			{
				accountId,
				type: "spent",
				txid: "44".repeat(32),
				vout: 1,
				k: 0,
				labelIndex: null,
				blockHeight: null,
				blockHash: null,
				spentInTxid: spend.txid,
				createdAt: new Date().toISOString(),
			},
		]);

		const url = new URL(`http://localhost:3000/v1/accounts/${accountId}/events?since=0`);
		const res = await handleGetEvents(accountId, url, db, rpc);

		expect(res.body.events[0].spentInTxHex).toBe(spend.rawHex);
		expect(res.body.events[0].txHex).toBeUndefined();
		expect(res.body.events[0].prevTxHexes).toBeUndefined();
	});

	describe("an event whose transaction elementsd cannot give", () => {
		const spentEvent = (accountId: string, spentInTxid: string) => ({
			accountId,
			type: "spent" as const,
			txid: "47".repeat(32),
			vout: 0,
			k: 0,
			labelIndex: null,
			blockHeight: null,
			blockHash: null,
			spentInTxid,
			createdAt: new Date().toISOString(),
		});

		it("is served without it when elementsd knows no such transaction", async () => {
			const db = createDatabase(":memory:");
			const accountId = "c6".repeat(32);
			db.insertEvents([spentEvent(accountId, "48".repeat(32))]);
			const url = new URL(`http://localhost:3000/v1/accounts/${accountId}/events?since=0`);

			const res = await handleGetEvents(accountId, url, db, new MockElementsRpcClient());

			expect(res.status).toBe(200);
			expect(res.body.eventTxs).toBe(true);
			expect(res.body.events[0].spentInTxHex).toBeUndefined();
		});

		it("is not served while elementsd does not answer", async () => {
			const db = createDatabase(":memory:");
			const accountId = "c7".repeat(32);
			db.insertEvents([spentEvent(accountId, "49".repeat(32))]);
			const rpc = new MockElementsRpcClient();
			rpc.getRawTransaction = async () => {
				throw new Error("connect ECONNREFUSED");
			};
			const url = new URL(`http://localhost:3000/v1/accounts/${accountId}/events?since=0`);

			const res = await handleGetEvents(accountId, url, db, rpc);

			expect(res.status).toBe(503);
			expect(res.body.error.code).toBe("NODE_UNAVAILABLE");
		});
	});

	it("serves authenticated GET /v1/accounts/:id/events via HTTP", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const status = new NodeStatus();
		const config = loadConfig();

		// Recipient keys
		const privkey = new Uint8Array(32);
		privkey[31] = 7;
		const pubkey = secp256k1.Point.fromPrivateKey(privkey).toRawBytes(true);
		const accountId = "c4".repeat(32);

		db.upsertAccount({
			accountId,
			network: "liquid-testnet",
			scanPubkey: bytesToHex(pubkey),
			scanPrivEnc: "enc",
			dekId: "dek",
			spendPubkey: bytesToHex(pubkey),
			labelIndices: [],
			birthdayHeight: 0,
			backfillHeight: 100,
			lastSeenAt: new Date().toISOString(),
			createdAt: new Date().toISOString(),
		});

		db.insertEvents([
			{
				accountId,
				type: "found",
				txid: "tx_http_test",
				vout: 0,
				k: 0,
				labelIndex: null,
				blockHeight: 100,
				blockHash: "block_100",
				spentInTxid: null,
				createdAt: new Date().toISOString(),
			},
		]);

		const serverApp = createServer({
			config,
			db,
			status,
			kms,
		});

		const basePath = `/v1/accounts/${accountId}/events`;
		const eventsUrl = `${basePath}?since=0&limit=10`;
		const authHeaders = createSchnorrAuthHeaders({
			method: "GET",
			network: config.network,
			path: eventsUrl,
			scanPrivHex: bytesToHex(privkey),
		});

		const req = new Request(`http://localhost:3000${eventsUrl}`, {
			method: "GET",
			headers: authHeaders,
		});

		const res = await serverApp.fetch(req);
		expect(res.status).toBe(200);

		const data = await res.json();
		expect(data.events).toHaveLength(1);
		expect(data.events[0].txid).toBe("tx_http_test");
		expect(data.nextSeq).toBe(1);
	});

	it("delivers events enriched with blockTime from block record or event record", async () => {
		const db = createDatabase(":memory:");
		const accountId = "c5".repeat(32);

		// Store block with height 200 and timestamp 1699999999
		db.insertBlock({
			height: 200,
			hash: "hash_200",
			prevHash: "hash_199",
			timestamp: 1699999999,
		});

		// Insert event associated with block 200
		db.insertEvents([
			{
				accountId,
				type: "found",
				txid: "tx_block_time_test",
				vout: 0,
				k: 0,
				labelIndex: null,
				blockHeight: 200,
				blockHash: "hash_200",
				spentInTxid: null,
				createdAt: new Date().toISOString(),
			},
		]);

		const url = new URL(`http://localhost:3000/v1/accounts/${accountId}/events?since=0`);
		const res = await handleGetEvents(accountId, url, db);

		expect(res.status).toBe(200);
		expect(res.body.events).toHaveLength(1);
		expect(res.body.events[0].txid).toBe("tx_block_time_test");
		expect(res.body.events[0].blockTime).toBe(1699999999);
	});
});
