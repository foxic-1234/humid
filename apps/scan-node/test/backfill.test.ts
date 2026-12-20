import { describe, expect, it } from "bun:test";

import { computeOutputTweak, taggedHash, toP2wpkhScriptPubKeyHex } from "@humid/sp-core";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { encryptAccountScanPriv, LocalKmsProvider } from "../src/accounts/kms";
import { BackfillWorker } from "../src/backfill/backfillWorker";
import { createDatabase } from "../src/db";
import type { ElementsBlock, ElementsRpcTx } from "../src/elements/types";
import { computeTransactionTweak } from "../src/tweaks/tweakCalculator";
import { MockElementsRpcClient } from "./support/elementsRpc";

function createTestRecipient() {
	const scanPriv = new Uint8Array(32);
	scanPriv[31] = 5;
	const scanPub = secp256k1.Point.fromPrivateKey(scanPriv).toRawBytes(true);

	const spendPriv = new Uint8Array(32);
	spendPriv[31] = 6;
	const spendPub = secp256k1.Point.fromPrivateKey(spendPriv).toRawBytes(true);

	return { scanPriv, scanPub, spendPriv, spendPub };
}

function makeSpTransactionToRecipient(
	txid: string,
	recipientScanPub: Uint8Array,
	recipientSpendPub: Uint8Array,
	height: number,
): { tx: ElementsRpcTx; tweakHex: string } {
	const senderPriv = new Uint8Array(32);
	senderPriv[31] = 1;
	const senderPub = secp256k1.Point.fromPrivateKey(senderPriv).toRawBytes(true);

	const outpointL = new Uint8Array(36);
	const inputHash = taggedHash("BIP0352/Inputs", new Uint8Array([...outpointL, ...senderPub]));
	const hashScalar = BigInt(`0x${bytesToHex(inputHash)}`);

	const recipientScanPoint = secp256k1.Point.fromHex(recipientScanPub);
	const S = recipientScanPoint.multiply(hashScalar).toRawBytes(true);
	const tk = computeOutputTweak(S, 0);
	const tkPoint = secp256k1.Point.BASE.multiply(tk);
	const spendPoint = secp256k1.Point.fromHex(recipientSpendPub);
	const destinationPoint = spendPoint.add(tkPoint);
	const xOnly = destinationPoint.toRawBytes(true).slice(1);

	const tx: ElementsRpcTx = {
		txid,
		version: 2,
		locktime: 0,
		vin: [
			{
				txid: "00".repeat(32),
				vout: 0,
				prevout: {
					value: 500000,
					scriptPubKey: {
						hex: toP2wpkhScriptPubKeyHex(senderPub),
						type: "v0_p2wpkh",
					},
				},
				txinwitness: ["", bytesToHex(senderPub)],
			},
		],
		vout: [
			{
				n: 0,
				value: 490000,
				scriptPubKey: {
					hex: `5120${bytesToHex(xOnly)}`,
					type: "v1_p2tr",
				},
			},
		],
	};

	const tweakRecord = computeTransactionTweak(tx, height);
	if (!tweakRecord) {
		throw new Error("Failed to compute tweak");
	}

	return { tx, tweakHex: tweakRecord.tweak };
}

describe("Backfill Worker", () => {
	it("rapidly catches up account through tx_tweaks from birthdayHeight to tip", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const rpc = new MockElementsRpcClient();
		const recipient = createTestRecipient();
		// Insert SP payment at height 110 into blocks and tx_tweaks
		const { tx, tweakHex } = makeSpTransactionToRecipient(
			"hist_tx_110",
			recipient.scanPub,
			recipient.spendPub,
			110,
		);

		// Set chain tip at height 150
		for (let h = 0; h <= 150; h++) {
			const block = {
				height: h,
				hash: `hash_${h}`,
				previousblockhash: h > 0 ? `hash_${h - 1}` : "",
				time: 1700000000 + h * 60,
				tx: h === 110 ? [tx] : [],
			} as unknown as ElementsBlock;
			rpc.addBlock(block);
			db.insertBlock({
				height: h,
				hash: block.hash,
				prevHash: block.previousblockhash ?? "",
				timestamp: block.time,
			});
		}

		db.insertTxTweaks([
			{
				txid: tx.txid,
				blockHeight: 110,
				tweak: tweakHex,
				outpointL: "00".repeat(36),
			},
		]);

		// Register account with birthdayHeight = 100
		const accountId = "b1".repeat(32);
		const { scanPrivEnc, compositeDekId } = await encryptAccountScanPriv(
			recipient.scanPriv,
			kms,
			accountId,
		);

		db.upsertAccount({
			accountId,
			network: "liquid-testnet",
			scanPubkey: bytesToHex(recipient.scanPub),
			scanPrivEnc,
			dekId: compositeDekId,
			spendPubkey: bytesToHex(recipient.spendPub),
			labelIndices: [],
			birthdayHeight: 100,
			backfillHeight: 100,
			lastSeenAt: new Date().toISOString(),
			createdAt: new Date().toISOString(),
		});

		const worker = new BackfillWorker(db, kms, rpc, {
			blockBatchSize: 200,
		});

		// Run backfill to tip
		await worker.backfillToTip();

		// Check account reached tip
		const updatedAccount = db.getAccount(accountId);
		expect(updatedAccount?.backfillHeight).toBeGreaterThanOrEqual(150);

		// Check the historical payment was detected during backfill
		const output = db.findOutput(accountId, "hist_tx_110", 0);
		expect(output).not.toBeNull();
		expect(output?.blockHeight).toBe(110);

		// Check event emitted
		const events = db.getEventsSince(accountId, 0, 10);
		expect(events).toHaveLength(1);
		expect(events[0].type).toBe("found");
		expect(events[0].txid).toBe("hist_tx_110");
	});

	it("fetches only the transactions that pay the account when outputs are stored with tweaks", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const rpc = new MockElementsRpcClient();
		const recipient = createTestRecipient();
		const mine = makeSpTransactionToRecipient(
			"aa".repeat(32),
			recipient.scanPub,
			recipient.spendPub,
			10,
		);
		const theirs = makeSpTransactionToRecipient(
			"bb".repeat(32),
			recipient.spendPub,
			recipient.scanPub,
			11,
		);
		for (let h = 0; h <= 20; h++) {
			const tx = h === 10 ? [mine.tx] : h === 11 ? [theirs.tx] : [];
			const block = {
				hash: `hash_${h}`,
				height: h,
				previousblockhash: h > 0 ? `hash_${h - 1}` : "",
				time: 1_700_000_000 + h * 60,
				tx,
			} as unknown as ElementsBlock;
			rpc.addBlock(block);
			db.insertBlock({
				hash: block.hash,
				height: h,
				prevHash: block.previousblockhash ?? "",
				timestamp: block.time,
			});
			db.insertTxTweaks(tx.map((t) => computeTransactionTweak(t, h)!));
		}
		const fetched: string[] = [];
		const getRawTransaction = rpc.getRawTransaction.bind(rpc);
		rpc.getRawTransaction = (txid, verbose) => {
			fetched.push(txid);
			return getRawTransaction(txid, verbose);
		};

		const accountId = "b7".repeat(32);
		const { scanPrivEnc, compositeDekId } = await encryptAccountScanPriv(
			recipient.scanPriv,
			kms,
			accountId,
		);
		db.upsertAccount({
			accountId,
			backfillHeight: 0,
			birthdayHeight: 0,
			createdAt: new Date().toISOString(),
			dekId: compositeDekId,
			labelIndices: [0],
			lastSeenAt: new Date().toISOString(),
			network: "liquid-testnet",
			scanPrivEnc,
			scanPubkey: bytesToHex(recipient.scanPub),
			spendPubkey: bytesToHex(recipient.spendPub),
		});

		await new BackfillWorker(db, kms, rpc).backfillToTip();

		expect(fetched).toEqual([mine.tx.txid]);
		expect(db.findOutput(accountId, mine.tx.txid, 0)?.blockHeight).toBe(10);
	});

	it("triggers rescan when birthdayHeight is shifted backwards", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const rpc = new MockElementsRpcClient();
		const recipient = createTestRecipient();

		rpc.addBlock({
			height: 100,
			hash: "hash_100",
			previousblockhash: "hash_99",
			time: 1700000000,
			tx: [],
		} as unknown as ElementsBlock);
		db.insertBlock({
			height: 100,
			hash: "hash_100",
			prevHash: "hash_99",
			timestamp: 1700000000,
		});

		const accountId = "b2".repeat(32);
		const { scanPrivEnc, compositeDekId } = await encryptAccountScanPriv(
			recipient.scanPriv,
			kms,
			accountId,
		);

		// Account already caught up to tip (100)
		db.upsertAccount({
			accountId,
			network: "liquid-testnet",
			scanPubkey: bytesToHex(recipient.scanPub),
			scanPrivEnc,
			dekId: compositeDekId,
			spendPubkey: bytesToHex(recipient.spendPub),
			labelIndices: [],
			birthdayHeight: 100,
			backfillHeight: 101,
			lastSeenAt: new Date().toISOString(),
			createdAt: new Date().toISOString(),
		});

		// Candidates should be empty when caught up
		let candidates = db.getBackfillCandidates(100);
		expect(candidates).toHaveLength(0);

		// Shift birthday backwards to height 50 (rescan)
		db.updateAccount(accountId, {
			birthdayHeight: 50,
			backfillHeight: 50,
		});

		// Now backfill candidates includes this account
		candidates = db.getBackfillCandidates(100);
		expect(candidates).toHaveLength(1);
		expect(candidates[0].accountId).toBe(accountId);
		expect(candidates[0].backfillHeight).toBe(50);
	});

	it("aborts backfill and preserves backfillHeight when transaction is unavailable from RPC", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const rpc = new MockElementsRpcClient();
		const recipient = createTestRecipient();

		// Insert blocks up to 120
		for (let h = 0; h <= 120; h++) {
			const block = {
				height: h,
				hash: `hash_${h}`,
				previousblockhash: h > 0 ? `hash_${h - 1}` : "",
				time: 1700000000 + h * 60,
				tx: [],
			} as unknown as ElementsBlock;
			rpc.addBlock(block);
			db.insertBlock({
				height: h,
				hash: block.hash,
				prevHash: block.previousblockhash ?? "",
				timestamp: block.time,
			});
		}

		// Insert tweak for a transaction that does NOT exist in RPC (unindexed or RPC failure)
		db.insertTxTweaks([
			{
				txid: "unindexed_tx_110",
				blockHeight: 110,
				tweak: "02" + "33".repeat(32),
				outpointL: "00".repeat(36),
			},
		]);

		const accountId = "b3".repeat(32);
		const { scanPrivEnc, compositeDekId } = await encryptAccountScanPriv(
			recipient.scanPriv,
			kms,
			accountId,
		);

		db.upsertAccount({
			accountId,
			network: "liquid-testnet",
			scanPubkey: bytesToHex(recipient.scanPub),
			scanPrivEnc,
			dekId: compositeDekId,
			spendPubkey: bytesToHex(recipient.spendPub),
			labelIndices: [],
			birthdayHeight: 100,
			backfillHeight: 100,
			lastSeenAt: new Date().toISOString(),
			createdAt: new Date().toISOString(),
		});

		const worker = new BackfillWorker(db, kms, rpc, {
			blockBatchSize: 200,
		});

		// Backfill step MUST abort and throw because tx is missing
		await expect(worker.processBackfillStep()).rejects.toThrow(
			"Backfill aborted: tx unindexed_tx_110 unavailable (txindex required?)",
		);

		// Account backfillHeight MUST NOT have been advanced past the uninspected transaction!
		const accountAfterFailure = db.getAccount(accountId);
		expect(accountAfterFailure?.backfillHeight).toBe(100);

		// Another account goes on although the first one cannot: its own history holds no such block.
		const otherId = "c4".repeat(32);
		const other = await encryptAccountScanPriv(recipient.scanPriv, kms, otherId);
		db.upsertAccount({
			...accountAfterFailure!,
			accountId: otherId,
			backfillHeight: 50,
			birthdayHeight: 50,
			dekId: other.compositeDekId,
			scanPrivEnc: other.scanPrivEnc,
		});
		const smallSteps = new BackfillWorker(db, kms, rpc, { blockBatchSize: 20 });
		await expect(smallSteps.processBackfillStep()).rejects.toThrow("Backfill aborted");
		expect(db.getAccount(accountId)?.backfillHeight).toBe(100);
		expect(db.getAccount(otherId)?.backfillHeight).toBe(70);

		// Now add the transaction to RPC (e.g. after indexing or RPC recovery)
		const { tx } = makeSpTransactionToRecipient(
			"unindexed_tx_110",
			recipient.scanPub,
			recipient.spendPub,
			110,
		);
		rpc.addBlock({
			height: 110,
			hash: "hash_110",
			previousblockhash: "hash_109",
			time: 1700000000 + 110 * 60,
			tx: [tx],
		} as unknown as ElementsBlock);

		// Retrying backfill should now succeed
		await worker.processBackfillStep();
		const accountAfterSuccess = db.getAccount(accountId);
		expect(accountAfterSuccess?.backfillHeight).toBeGreaterThan(100);

		db.close();
	});

	it("generates spent event and marks output spent during backfill if output is spent historically", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const rpc = new MockElementsRpcClient();
		const recipient = createTestRecipient();

		// Insert SP payment at height 110 into blocks and tx_tweaks
		const { tx, tweakHex } = makeSpTransactionToRecipient(
			"hist_tx_spent_110",
			recipient.scanPub,
			recipient.spendPub,
			110,
		);

		for (let h = 0; h <= 150; h++) {
			const block = {
				height: h,
				hash: `hash_${h}`,
				previousblockhash: h > 0 ? `hash_${h - 1}` : "",
				time: 1700000000 + h * 60,
				tx: h === 110 ? [tx] : [],
			} as unknown as ElementsBlock;
			rpc.addBlock(block);
			db.insertBlock({
				height: h,
				hash: block.hash,
				prevHash: block.previousblockhash ?? "",
				timestamp: block.time,
			});
		}

		db.insertTxTweaks([
			{
				txid: tx.txid,
				blockHeight: 110,
				tweak: tweakHex,
				outpointL: "00".repeat(36),
			},
		]);

		// Mark the output as spent on chain historically (gettxout will return null)
		rpc.markOutputSpent(tx.txid, 0);

		// Register account with birthdayHeight = 100
		const accountId = "b4".repeat(32);
		const { scanPrivEnc, compositeDekId } = await encryptAccountScanPriv(
			recipient.scanPriv,
			kms,
			accountId,
		);

		db.upsertAccount({
			accountId,
			network: "liquid-testnet",
			scanPubkey: bytesToHex(recipient.scanPub),
			scanPrivEnc,
			dekId: compositeDekId,
			spendPubkey: bytesToHex(recipient.spendPub),
			labelIndices: [],
			birthdayHeight: 100,
			backfillHeight: 100,
			lastSeenAt: new Date().toISOString(),
			createdAt: new Date().toISOString(),
		});

		const worker = new BackfillWorker(db, kms, rpc, {
			blockBatchSize: 200,
		});

		await worker.backfillToTip();

		// Output in DB must be recorded as spent
		const output = db.findOutput(accountId, tx.txid, 0);
		expect(output).not.toBeNull();
		expect(output?.spentInTxid).toBe("unknown");

		// Events must include BOTH 'found' and 'spent' in sequence
		const events = db.getEventsSince(accountId, 0, 10);
		expect(events).toHaveLength(2);
		expect(events[0].type).toBe("found");
		expect(events[0].txid).toBe(tx.txid);
		expect(events[1].type).toBe("spent");
		expect(events[1].txid).toBe(tx.txid);

		db.close();
	});
});
