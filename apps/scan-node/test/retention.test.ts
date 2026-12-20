import { describe, expect, it } from "bun:test";

import { encryptAccountScanPriv, LocalKmsProvider } from "../src/accounts/kms";
import { createDatabase } from "../src/db";
import { RetentionWorker } from "../src/maintenance/retentionWorker";
import { AccountMatcher } from "../src/matcher/matcher";

describe("Retention", () => {
	it("retention worker prunes inactive accounts and their events/outputs and evicts from key cache", async () => {
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const matcher = new AccountMatcher(db, kms);

		const retentionWorker = new RetentionWorker(db, {
			retentionMonths: 6,
			onAccountPruned: (id) => matcher.evictAccount(id),
		});

		const now = new Date();
		const activeIso = now.toISOString();

		const oldDate = new Date();
		oldDate.setMonth(oldDate.getMonth() - 8); // 8 months old (> 6 months)
		const expiredIso = oldDate.toISOString();

		const activeScanPriv = "01".repeat(32);
		const { scanPrivEnc: enc1, compositeDekId: dek1 } = await encryptAccountScanPriv(
			activeScanPriv,
			kms,
			"active_account_1",
		);

		const inactiveScanPriv = "02".repeat(32);
		const { scanPrivEnc: enc2, compositeDekId: dek2 } = await encryptAccountScanPriv(
			inactiveScanPriv,
			kms,
			"inactive_account_2",
		);

		// 1. Active account
		db.upsertAccount({
			accountId: "active_account_1",
			network: "liquid-testnet",
			scanPubkey: "02" + "aa".repeat(32),
			scanPrivEnc: enc1,
			dekId: dek1,
			spendPubkey: "02" + "bb".repeat(32),
			labelIndices: [],
			birthdayHeight: 100,
			backfillHeight: 100,
			lastSeenAt: activeIso,
			createdAt: activeIso,
		});

		// 2. Inactive account (to be pruned)
		db.upsertAccount({
			accountId: "inactive_account_2",
			network: "liquid-testnet",
			scanPubkey: "02" + "cc".repeat(32),
			scanPrivEnc: enc2,
			dekId: dek2,
			spendPubkey: "02" + "dd".repeat(32),
			labelIndices: [],
			birthdayHeight: 50,
			backfillHeight: 50,
			lastSeenAt: expiredIso,
			createdAt: expiredIso,
		});

		db.insertEvents([
			{
				accountId: "inactive_account_2",
				type: "found",
				txid: "tx_old",
				vout: 0,
				k: 0,
				labelIndex: null,
				blockHeight: 60,
				blockHash: "hash_60",
				spentInTxid: null,
				createdAt: expiredIso,
			},
		]);

		db.upsertOutput({
			accountId: "inactive_account_2",
			txid: "tx_old",
			vout: 0,
			k: 0,
			labelIndex: null,
			blockHeight: 60,
			blockHash: "hash_60",
			spentInTxid: null,
		});

		expect(db.getAllAccounts().length).toBe(2);

		// Populate matcher cache for both accounts
		const cachedKeys = await matcher.getActiveAccounts();
		expect(cachedKeys).toHaveLength(2);
		expect(matcher.hasCachedAccount("active_account_1")).toBe(true);
		expect(matcher.hasCachedAccount("inactive_account_2")).toBe(true);

		const inactiveCachedKey = cachedKeys.find((k) => k.accountId === "inactive_account_2")!;
		expect(Array.from(inactiveCachedKey.b_scan)).not.toEqual(Array.from({ length: 32 }, () => 0));

		// Run pruning
		const pruned = retentionWorker.pruneOnce();
		expect(pruned.prunedAccounts).toBe(1);
		expect(pruned.prunedEvents).toBe(1);
		expect(pruned.prunedOutputs).toBe(1);
		expect(pruned.prunedAccountIds).toEqual(["inactive_account_2"]);

		// Active account preserved, inactive removed from DB
		expect(db.getAllAccounts().length).toBe(1);
		expect(db.getAccount("active_account_1")).not.toBeNull();
		expect(db.getAccount("inactive_account_2")).toBeNull();

		// Matcher cache evicted inactive account and zeroized its memory
		expect(matcher.hasCachedAccount("active_account_1")).toBe(true);
		expect(matcher.hasCachedAccount("inactive_account_2")).toBe(false);
		expect(matcher.getCachedAccountsCount()).toBe(1);
		expect(Array.from(inactiveCachedKey.b_scan)).toEqual(Array.from({ length: 32 }, () => 0));
	});
});
