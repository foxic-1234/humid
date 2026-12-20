import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bytesToHex } from "@noble/hashes/utils.js";

import {
	decryptAccountScanPriv,
	encryptAccountScanPriv,
	LocalKmsProvider,
} from "../src/accounts/kms";
import { rotateMasterKey } from "../src/accounts/rotateMasterKey";
import { createDatabase, SqliteAdapter } from "../src/db";
import type { DatabaseAdapter } from "../src/db/types";
import { rotateMasterKeyCommand } from "../src/tools/rotateMasterKeyCommand";

const OLD_KEY = "0a".repeat(32);
const NEW_KEY = "0b".repeat(32);
const OTHER_KEY = "0c".repeat(32);

const scanKey = (i: number) => new Uint8Array(32).fill(i + 1);

async function addAccount(db: DatabaseAdapter, kms: LocalKmsProvider, i: number): Promise<string> {
	const accountId = `account-${i}`;
	const { scanPrivEnc, compositeDekId } = await encryptAccountScanPriv(scanKey(i), kms, accountId);
	db.upsertAccount({
		accountId,
		network: "liquid-testnet",
		scanPubkey: "02".padEnd(66, "1"),
		scanPrivEnc,
		dekId: compositeDekId,
		spendPubkey: "03".padEnd(66, "2"),
		labelIndices: [],
		birthdayHeight: 0,
		backfillHeight: 0,
		lastSeenAt: new Date().toISOString(),
		createdAt: new Date().toISOString(),
	});
	return accountId;
}

async function opens(db: DatabaseAdapter, kms: LocalKmsProvider, accountId: string) {
	const account = db.getAccount(accountId)!;
	try {
		return bytesToHex(
			await decryptAccountScanPriv(account.scanPrivEnc, account.dekId, kms, accountId),
		);
	} catch {
		return null;
	}
}

describe("master key rotation", () => {
	const oldKms = new LocalKmsProvider(OLD_KEY);
	const newKms = new LocalKmsProvider(NEW_KEY);

	it("re-wraps every data key and leaves the encrypted scan keys alone", async () => {
		const db = createDatabase();
		const ids = [await addAccount(db, oldKms, 0), await addAccount(db, oldKms, 1)];
		const before = ids.map((id) => db.getAccount(id)!);

		expect(await rotateMasterKey(db, oldKms, newKms)).toEqual({
			rewrapped: 2,
			alreadyNew: 0,
			changedMeanwhile: 0,
		});

		for (const [i, id] of ids.entries()) {
			const after = db.getAccount(id)!;
			expect(after.scanPrivEnc).toBe(before[i]!.scanPrivEnc);
			expect(after.dekId).not.toBe(before[i]!.dekId);
			expect(await opens(db, newKms, id)).toBe(bytesToHex(scanKey(i)));
			expect(await opens(db, oldKms, id)).toBeNull();
		}
	});

	it("can run again after an interruption", async () => {
		const db = createDatabase();
		const a = await addAccount(db, newKms, 0);
		const b = await addAccount(db, oldKms, 1);

		expect(await rotateMasterKey(db, oldKms, newKms)).toEqual({
			rewrapped: 1,
			alreadyNew: 1,
			changedMeanwhile: 0,
		});
		expect(await opens(db, newKms, a)).toBe(bytesToHex(scanKey(0)));
		expect(await opens(db, newKms, b)).toBe(bytesToHex(scanKey(1)));
		expect(await rotateMasterKey(db, oldKms, newKms)).toEqual({
			rewrapped: 0,
			alreadyNew: 2,
			changedMeanwhile: 0,
		});
	});

	it("changes nothing when an account opens with neither key", async () => {
		const db = createDatabase();
		const a = await addAccount(db, oldKms, 0);
		await addAccount(db, new LocalKmsProvider(OTHER_KEY), 1);
		const dekBefore = db.getAccount(a)!.dekId;

		await expect(rotateMasterKey(db, oldKms, newKms)).rejects.toThrow(
			"1 account(s) open with neither master key",
		);
		expect(db.getAccount(a)!.dekId).toBe(dekBefore);
	});

	it("leaves an account registered again during the run on its new data key", async () => {
		const db = createDatabase();
		const a = await addAccount(db, oldKms, 0);
		let registered = false;
		const racingKms = new LocalKmsProvider(NEW_KEY);
		const wrap = racingKms.wrapKey.bind(racingKms);
		racingKms.wrapKey = async (dek) => {
			if (!registered) {
				registered = true;
				await addAccount(db, oldKms, 0);
			}
			return wrap(dek);
		};

		expect(await rotateMasterKey(db, oldKms, racingKms)).toEqual({
			rewrapped: 0,
			alreadyNew: 0,
			changedMeanwhile: 1,
		});
		expect(await opens(db, oldKms, a)).toBe(bytesToHex(scanKey(0)));
		expect(await opens(db, newKms, a)).toBeNull();
	});
});

describe("rotate-master-key command", () => {
	let dir: string | null = null;
	afterEach(() => {
		try {
			if (dir) rmSync(dir, { recursive: true, force: true });
		} catch {
			// Windows keeps a closed SQLite file locked until its statements are collected.
		}
		dir = null;
	});

	async function databaseFile(): Promise<string> {
		dir = mkdtempSync(join(tmpdir(), "scan-node-kek-"));
		const path = join(dir, "scan-node.db");
		const db = new SqliteAdapter(path);
		await addAccount(db, new LocalKmsProvider(OLD_KEY), 0);
		db.close();
		return path;
	}

	async function run(env: Record<string, string | undefined>) {
		const lines: string[] = [];
		const code = await rotateMasterKeyCommand(env, (line) => lines.push(line));
		return { code, output: lines.join("\n") };
	}

	it("rotates a database file and prints no key", async () => {
		const path = await databaseFile();
		const { code, output } = await run({
			DB_PATH: path,
			KMS_LOCAL_MASTER_KEY: OLD_KEY,
			NEW_KMS_LOCAL_MASTER_KEY: NEW_KEY,
		});
		expect(code).toBe(0);
		expect(output).toContain("Re-wrapped: 1.");
		expect(output).not.toContain(OLD_KEY);
		expect(output).not.toContain(NEW_KEY);

		const db = new SqliteAdapter(path);
		try {
			expect(await opens(db, new LocalKmsProvider(NEW_KEY), "account-0")).toBe(
				bytesToHex(scanKey(0)),
			);
		} finally {
			db.close();
		}
	});

	it("refuses bad or equal keys and a missing database", async () => {
		const path = await databaseFile();
		const base = { DB_PATH: path, KMS_LOCAL_MASTER_KEY: OLD_KEY };
		expect((await run({ ...base, NEW_KMS_LOCAL_MASTER_KEY: "abc" })).code).toBe(2);
		expect((await run({ ...base, NEW_KMS_LOCAL_MASTER_KEY: OLD_KEY.toUpperCase() })).code).toBe(2);
		const missing = await run({
			...base,
			DB_PATH: join(dir!, "missing.db"),
			NEW_KMS_LOCAL_MASTER_KEY: NEW_KEY,
		});
		expect(missing.code).toBe(2);
		expect(missing.output).toContain("No database");
	});

	it("fails when the current key is wrong", async () => {
		const path = await databaseFile();
		const { code, output } = await run({
			DB_PATH: path,
			KMS_LOCAL_MASTER_KEY: OTHER_KEY,
			NEW_KMS_LOCAL_MASTER_KEY: NEW_KEY,
		});
		expect(code).toBe(1);
		expect(output).toContain("nothing was changed");
	});
});
