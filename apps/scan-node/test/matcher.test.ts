import { describe, expect, it } from "bun:test";

import {
	computeLabelTweak,
	computeOutputTweak,
	deriveLabeledSpendPublicKey,
	taggedHash,
	toP2wpkhScriptPubKeyHex,
} from "@humid/sp-core";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { encryptAccountScanPriv, LocalKmsProvider } from "../src/accounts/kms";
import { createDatabase } from "../src/db";
import type { ElementsBlock, ElementsRpcTx } from "../src/elements/types";
import { AccountMatcher } from "../src/matcher/matcher";
import { SpendTracker } from "../src/matcher/spendTracker";
import { computeTransactionTweak } from "../src/tweaks/tweakCalculator";

function createTestRecipient() {
	const scanPriv = new Uint8Array(32);
	scanPriv[31] = 2; // b_scan = 2
	const scanPub = secp256k1.Point.fromPrivateKey(scanPriv).toRawBytes(true);

	const spendPriv = new Uint8Array(32);
	spendPriv[31] = 3; // b_spend = 3
	const spendPub = secp256k1.Point.fromPrivateKey(spendPriv).toRawBytes(true);

	return {
		scanPriv,
		scanPub,
		spendPriv,
		spendPub,
	};
}

function makeSpTransactionToRecipient(
	txid: string,
	recipientScanPub: Uint8Array,
	recipientSpendPub: Uint8Array,
): { tx: ElementsRpcTx; tweakHex: string } {
	// Sender private key
	const senderPriv = new Uint8Array(32);
	senderPriv[31] = 1;
	const senderPub = secp256k1.Point.fromPrivateKey(senderPriv).toRawBytes(true);

	// Compute silent payment destination P_0
	const outpointL = new Uint8Array(36);
	const inputHash = taggedHash("BIP0352/Inputs", new Uint8Array([...outpointL, ...senderPub]));
	const hashScalar = BigInt(`0x${bytesToHex(inputHash)}`);

	const recipientScanPoint = secp256k1.Point.fromHex(recipientScanPub);
	const S = recipientScanPoint.multiply(hashScalar).toRawBytes(true);
	const tk = computeOutputTweak(S, 0);
	const tkPoint = secp256k1.Point.BASE.multiply(tk);
	const spendPoint = secp256k1.Point.fromHex(recipientSpendPub);
	const destinationPoint = spendPoint.add(tkPoint);
	const xOnly = destinationPoint.toRawBytes(true).slice(1); // 32-byte x-only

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

	const tweakRecord = computeTransactionTweak(tx, 100);
	if (!tweakRecord) {
		throw new Error("Failed to compute tweak for test transaction");
	}

	return { tx, tweakHex: tweakRecord.tweak };
}

describe("Matcher & Spend Tracking", () => {
	it("detects silent payment output for registered account (found event)", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const recipient = createTestRecipient();

		const accountId = "a1".repeat(32);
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
			birthdayHeight: 50,
			backfillHeight: 100,
			lastSeenAt: new Date().toISOString(),
			createdAt: new Date().toISOString(),
		});

		const matcher = new AccountMatcher(db, kms);
		const { tx, tweakHex } = makeSpTransactionToRecipient(
			"tx_found_001",
			recipient.scanPub,
			recipient.spendPub,
		);

		// Match in mempool
		const events = await matcher.matchMempoolTx(tx, tweakHex);
		expect(events).toHaveLength(1);
		expect(events[0].type).toBe("found");
		expect(events[0].txid).toBe("tx_found_001");
		expect(events[0].vout).toBe(0);
		expect(events[0].k).toBe(0);
		expect(events[0].blockHeight).toBeNull();

		// Check output recorded in DB
		const output = db.findOutput(accountId, "tx_found_001", 0);
		expect(output).not.toBeNull();
		expect(output?.spentInTxid).toBeNull();
	});

	it("promotes mempool output to confirmed block (confirmed event)", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const recipient = createTestRecipient();

		const accountId = "a2".repeat(32);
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
			birthdayHeight: 50,
			backfillHeight: 100,
			lastSeenAt: new Date().toISOString(),
			createdAt: new Date().toISOString(),
		});

		const matcher = new AccountMatcher(db, kms);
		const { tx, tweakHex } = makeSpTransactionToRecipient(
			"tx_confirmed_002",
			recipient.scanPub,
			recipient.spendPub,
		);

		// 1. Seen in mempool first
		await matcher.matchMempoolTx(tx, tweakHex);

		// 2. Block confirms the transaction at height 105
		const block = {
			hash: "block_hash_105",
			height: 105,
			previousblockhash: "block_hash_104",
			time: 1700000000,
			tx: [tx],
		} as unknown as ElementsBlock;

		const blockTweaks = [
			{
				txid: tx.txid,
				blockHeight: 105,
				tweak: tweakHex,
				outpointL: "00".repeat(36),
			},
		];

		const confirmedEvents = await matcher.matchBlock(block, blockTweaks);
		expect(confirmedEvents).toHaveLength(1);
		expect(confirmedEvents[0].type).toBe("confirmed");
		expect(confirmedEvents[0].blockHeight).toBe(105);
		expect(confirmedEvents[0].blockHash).toBe("block_hash_105");

		const updatedOutput = db.findOutput(accountId, tx.txid, 0);
		expect(updatedOutput?.blockHeight).toBe(105);
	});

	it("tracks spends when a transaction spends a tracked silent payment output (spent event)", () => {
		const db = createDatabase(":memory:");
		const spendTracker = new SpendTracker(db);
		const accountId = "a3".repeat(32);

		// Seed tracked output
		db.upsertOutput({
			accountId,
			txid: "funding_tx_003",
			vout: 0,
			k: 0,
			labelIndex: null,
			blockHeight: 100,
			blockHash: "block_100",
			spentInTxid: null,
		});

		// Create spending block
		const spendingTx: ElementsRpcTx = {
			txid: "sweep_tx_004",
			version: 2,
			locktime: 0,
			vin: [
				{
					txid: "funding_tx_003",
					vout: 0,
				},
			],
			vout: [],
		};

		const block = {
			hash: "block_hash_101",
			height: 101,
			previousblockhash: "block_hash_100",
			time: 1700000050,
			tx: [spendingTx],
		} as unknown as ElementsBlock;

		const spentEvents = spendTracker.processBlockSpends(block);
		expect(spentEvents).toHaveLength(1);
		expect(spentEvents[0].type).toBe("spent");
		expect(spentEvents[0].txid).toBe("funding_tx_003");
		expect(spentEvents[0].vout).toBe(0);
		expect(spentEvents[0].spentInTxid).toBe("sweep_tx_004");
		expect(spentEvents[0].blockHeight).toBe(101);

		// Verify output updated in DB
		const output = db.findOutput(accountId, "funding_tx_003", 0);
		expect(output?.spentInTxid).toBe("sweep_tx_004");
	});

	it("reports a mempool spend without marking the output spent, then its block again", () => {
		const db = createDatabase(":memory:");
		const spendTracker = new SpendTracker(db);
		const accountId = "a5".repeat(32);
		db.upsertOutput({
			accountId,
			txid: "funding_tx_005",
			vout: 2,
			k: 0,
			labelIndex: null,
			blockHeight: 100,
			blockHash: "block_100",
			spentInTxid: null,
		});
		const spendingTx = {
			txid: "sweep_tx_006",
			vin: [
				{ txid: "funding_tx_005", vout: 2 },
				{ txid: "other_tx", vout: 0 },
			],
			vout: [],
		} as unknown as ElementsRpcTx;

		const unconfirmed = spendTracker.processMempoolSpends(spendingTx);
		expect(unconfirmed).toHaveLength(1);
		expect(unconfirmed[0]).toMatchObject({
			type: "spent",
			txid: "funding_tx_005",
			vout: 2,
			spentInTxid: "sweep_tx_006",
			blockHeight: null,
			blockHash: null,
		});
		expect(db.findOutput(accountId, "funding_tx_005", 2)?.spentInTxid).toBeNull();

		const mined = spendTracker.processBlockSpends({
			hash: "block_hash_101",
			height: 101,
			previousblockhash: "block_100",
			time: 1700000050,
			tx: [spendingTx],
		} as unknown as ElementsBlock);
		expect(mined).toHaveLength(1);
		expect(mined[0]).toMatchObject({ spentInTxid: "sweep_tx_006", blockHeight: 101 });
		// Once mined, the output is spent: a replay of the mempool spend reports nothing.
		expect(spendTracker.processMempoolSpends(spendingTx)).toEqual([]);
	});

	it("handles reorg rollback: emits reorged events and restores spent outputs", () => {
		const db = createDatabase(":memory:");
		const accountId = "a4".repeat(32);

		// 1. Output confirmed at height 102
		db.upsertOutput({
			accountId,
			txid: "orphaned_tx_102",
			vout: 1,
			k: 0,
			labelIndex: null,
			blockHeight: 102,
			blockHash: "block_102",
			spentInTxid: null,
		});

		// 2. Output confirmed at height 100, spent in block 102
		db.upsertOutput({
			accountId,
			txid: "safe_tx_100",
			vout: 0,
			k: 0,
			labelIndex: null,
			blockHeight: 100,
			blockHash: "block_100",
			spentInTxid: "sweep_tx_102",
			spentBlockHeight: 102,
		});

		// Reorg back to height 101
		const res = db.reorgOutputsAndEventsAboveHeight(101);
		expect(res.reorgedOutputsCount).toBe(1);
		expect(res.restoredSpendsCount).toBe(1);

		// Orphaned output should be deleted from outputs
		const orphaned = db.findOutput(accountId, "orphaned_tx_102", 1);
		expect(orphaned).toBeNull();

		// Safe output should have spentInTxid reset to null
		const safe = db.findOutput(accountId, "safe_tx_100", 0);
		expect(safe).not.toBeNull();
		expect(safe?.spentInTxid).toBeNull();

		// A reorged event for the orphaned output, and one for the output whose spend left the chain
		const reorged = db.getEventsSince(accountId, 0, 10).filter((e) => e.type === "reorged");
		expect(reorged.map((e) => e.txid).sort()).toEqual(["orphaned_tx_102", "safe_tx_100"]);
		const restoredSpend = reorged.find((e) => e.txid === "safe_tx_100");
		expect(restoredSpend?.spentInTxid).toBe("sweep_tx_102");
		expect(restoredSpend?.blockHeight).toBe(100);
	});

	it("evicts account and zeroizes cached b_scan in memory", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const recipient = createTestRecipient();

		const accountId = "e1".repeat(32);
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
			labelIndices: [1],
			birthdayHeight: 50,
			backfillHeight: 100,
			lastSeenAt: new Date().toISOString(),
			createdAt: new Date().toISOString(),
		});

		const matcher = new AccountMatcher(db, kms);
		expect(matcher.hasCachedAccount(accountId)).toBe(false);

		// 1. First get/match decrypts and caches the account key
		const accounts = await matcher.getActiveAccounts();
		expect(accounts).toHaveLength(1);
		expect(matcher.hasCachedAccount(accountId)).toBe(true);
		expect(matcher.getCachedAccountsCount()).toBe(1);

		const cachedKeyBefore = accounts[0];
		expect(Array.from(cachedKeyBefore.b_scan)).not.toEqual(Array.from({ length: 32 }, () => 0));

		// 2. Evict account
		matcher.evictAccount(accountId);
		expect(matcher.hasCachedAccount(accountId)).toBe(false);
		expect(matcher.getCachedAccountsCount()).toBe(0);

		// 3. Verify that the previous b_scan buffer in memory was zeroized
		expect(Array.from(cachedKeyBefore.b_scan)).toEqual(Array.from({ length: 32 }, () => 0));
	});

	it("dynamically picks up new label indices after account update and eviction", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const recipient = createTestRecipient();

		const accountId = "e2".repeat(32);
		const { scanPrivEnc, compositeDekId } = await encryptAccountScanPriv(
			recipient.scanPriv,
			kms,
			accountId,
		);

		// Account initially registered with NO labels
		db.upsertAccount({
			accountId,
			network: "liquid-testnet",
			scanPubkey: bytesToHex(recipient.scanPub),
			scanPrivEnc,
			dekId: compositeDekId,
			spendPubkey: bytesToHex(recipient.spendPub),
			labelIndices: [],
			birthdayHeight: 50,
			backfillHeight: 100,
			lastSeenAt: new Date().toISOString(),
			createdAt: new Date().toISOString(),
		});

		const matcher = new AccountMatcher(db, kms);

		// Populate cache with initial empty labels
		await matcher.getActiveAccounts();
		expect(matcher.hasCachedAccount(accountId)).toBe(true);

		// Create a transaction sent to label index 5
		const labelTweak = computeLabelTweak(recipient.scanPriv, 5);
		const labeledSpendPub = deriveLabeledSpendPublicKey(recipient.spendPub, labelTweak);

		const { tx, tweakHex } = makeSpTransactionToRecipient(
			"tx_labeled_005",
			recipient.scanPub,
			labeledSpendPub,
		);

		// Matching before updating labels returns no match
		const eventsBefore = await matcher.matchMempoolTx(tx, tweakHex);
		expect(eventsBefore).toHaveLength(0);

		// Now update labels in DB and trigger eviction (simulating PATCH /v1/accounts/:id)
		db.updateAccount(accountId, { labelIndices: [5] });
		matcher.evictAccount(accountId);

		// Matching after eviction picks up new label index and detects payment!
		const eventsAfter = await matcher.matchMempoolTx(tx, tweakHex);
		expect(eventsAfter).toHaveLength(1);
		expect(eventsAfter[0].type).toBe("found");
		expect(eventsAfter[0].txid).toBe("tx_labeled_005");
		expect(eventsAfter[0].labelIndex).toBe(5);
	});

	it("skips a transaction whose raw hex does not parse, for every account", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const recipient = createTestRecipient();
		const accountId = "e3".repeat(32);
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
			labelIndices: [1, 2],
			birthdayHeight: 50,
			backfillHeight: 100,
			lastSeenAt: new Date().toISOString(),
			createdAt: new Date().toISOString(),
		});
		const matcher = new AccountMatcher(db, kms);
		const { tx, tweakHex } = makeSpTransactionToRecipient(
			"tx_bad_hex",
			recipient.scanPub,
			recipient.spendPub,
		);

		const events = await matcher.matchMempoolTx({ ...tx, hex: "00" }, tweakHex);

		expect(events).toEqual([]);
	});
});
