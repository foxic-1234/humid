import { describe, expect, it } from "bun:test";

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

import {
	decryptAccountScanPriv,
	decryptScanPriv,
	encryptAccountScanPriv,
	encryptScanPriv,
	LocalKmsProvider,
	zeroize,
} from "../src/accounts/kms";
import {
	handleDeleteAccount,
	handleGetAccountStatus,
	handleRegisterAccount,
	handleUpdateAccount,
} from "../src/accounts/routes";
import {
	CURVE_ORDER,
	MAX_LABELS,
	validateLabelIndices,
	validateRegistrationPayload,
} from "../src/accounts/validation";
import { createDatabase } from "../src/db";
import { computeAccountId } from "./support/auth";

describe("Accounts, KMS & Lifecycle", () => {
	const scanPrivHex = "1111111111111111111111111111111111111111111111111111111111111111";
	const scanPrivBytes = new Uint8Array(32).fill(0x11);
	const scanPubBytes = secp256k1.Point.fromPrivateKey(scanPrivBytes).toRawBytes(true);
	const scanPubkeyHex = bytesToHex(scanPubBytes);

	const spendPrivBytes = new Uint8Array(32).fill(0x22);
	const spendPubBytes = secp256k1.Point.fromPrivateKey(spendPrivBytes).toRawBytes(true);
	const spendPubkeyHex = bytesToHex(spendPubBytes);

	const network = "liquid-testnet";
	const expectedAccountId = computeAccountId(network, scanPubkeyHex);

	it("performs envelope encryption and decryption roundtrip for scanPriv", async () => {
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const { scanPrivEnc, dekId, wrappedDek } = await encryptScanPriv(scanPrivHex, kms);

		expect(scanPrivEnc).not.toBe(scanPrivHex);
		expect(scanPrivEnc.length).toBeGreaterThan(64);

		const decryptedHex = await decryptScanPriv(scanPrivEnc, wrappedDek, dekId, kms);
		expect(decryptedHex).toBe(scanPrivHex);
	});

	it("binds envelope encryption to accountId via AAD and prevents cross-account ciphertext swapping", async () => {
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const accountA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		const accountB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

		// Encrypt scanPriv for Account A
		const { scanPrivEnc: encA, compositeDekId: dekA } = await encryptAccountScanPriv(
			scanPrivHex,
			kms,
			accountA,
		);

		// Decrypt for Account A succeeds
		const decryptedA = await decryptAccountScanPriv(encA, dekA, kms, accountA);
		expect(bytesToHex(decryptedA)).toBe(scanPrivHex);

		// Attacker attempts to swap Account A's ciphertext into Account B in the database
		// Decryption for Account B MUST throw authentication failure
		await expect(decryptAccountScanPriv(encA, dekA, kms, accountB)).rejects.toThrow();

		// Decryption with tampered ciphertext MUST also throw
		const tamperedEnc = encA.slice(0, 40) + "00" + encA.slice(42);
		await expect(decryptAccountScanPriv(tamperedEnc, dekA, kms, accountA)).rejects.toThrow();
	});

	it("strictly enforces AAD matching and rejects downgrade attacks (ciphertexts without AAD)", async () => {
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const accountId = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

		// Encryption without accountId AAD
		const { scanPrivEnc: noAadEnc, compositeDekId: noAadDek } = await encryptAccountScanPriv(
			scanPrivHex,
			kms,
		);

		// Decrypting with accountId MUST fail authentication tag verification (no downgrade fallback)
		await expect(decryptAccountScanPriv(noAadEnc, noAadDek, kms, accountId)).rejects.toThrow();

		// Conversely, ciphertext encrypted with accountId MUST fail if decrypted without AAD
		const { scanPrivEnc: withAadEnc, compositeDekId: withAadDek } = await encryptAccountScanPriv(
			scanPrivHex,
			kms,
			accountId,
		);
		await expect(decryptAccountScanPriv(withAadEnc, withAadDek, kms, undefined)).rejects.toThrow();
	});

	it("validates master KEK in LocalKmsProvider constructor", async () => {
		// Rejects without master key and without allowEphemeral
		expect(() => new LocalKmsProvider()).toThrow(
			"Master KEK is required; refusing to start with an ephemeral KEK without allowEphemeral: true",
		);

		// Rejects invalid hex strings / wrong length
		expect(() => new LocalKmsProvider("invalid_hex")).toThrow(
			"Master KEK must be exactly 32 bytes (64 hex characters)",
		);
		expect(() => new LocalKmsProvider("0123456789abcdef")).toThrow(
			"Master KEK must be exactly 32 bytes (64 hex characters)",
		);
		expect(() => new LocalKmsProvider("zz".repeat(32))).toThrow(
			"Master KEK must be exactly 32 bytes (64 hex characters)",
		);

		// Accepts valid 64-character hex master key
		const masterKeyHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
		const kms = new LocalKmsProvider(masterKeyHex);
		const { scanPrivEnc, dekId, wrappedDek } = await encryptScanPriv(scanPrivHex, kms);
		const decrypted = await decryptScanPriv(scanPrivEnc, wrappedDek, dekId, kms);
		expect(decrypted).toBe(scanPrivHex);
	});

	it("zeroizes buffers properly", () => {
		const buf = new Uint8Array([1, 2, 3, 4, 5]);
		zeroize(buf);
		expect(Array.from(buf)).toEqual([0, 0, 0, 0, 0]);
	});

	it("computes deterministic accountId according to ADR-D4", () => {
		const derivedId = computeAccountId(network, scanPubkeyHex);
		expect(derivedId).toHaveLength(64);
		expect(derivedId).toBe(expectedAccountId);
	});

	it("validates valid registration payloads and rejects malformed ones", () => {
		const validPayload = {
			network,
			scanPriv: scanPrivHex,
			spendPub: spendPubkeyHex,
			labelIndices: [0, 1, 2],
			birthdayHeight: 1000,
		};

		const result = validateRegistrationPayload(expectedAccountId, validPayload, 2000);
		expect(result.accountId).toBe(expectedAccountId);
		expect(result.scanPubkeyHex).toBe(scanPubkeyHex);
		expect(result.birthdayHeight).toBe(1000);

		// Mismatched accountId in path
		expect(() => {
			validateRegistrationPayload("00".repeat(32), validPayload, 2000);
		}).toThrow("account_id mismatch");

		// Invalid scanPriv (scalar = 0)
		expect(() => {
			validateRegistrationPayload(expectedAccountId, {
				...validPayload,
				scanPriv: "00".repeat(32),
			});
		}).toThrow("scalar out of range");

		// Verify CURVE_ORDER matches canonical secp256k1 curve order
		expect(CURVE_ORDER).toBe(secp256k1.CURVE.n);

		// Invalid scanPriv (scalar = CURVE_ORDER)
		expect(() => {
			validateRegistrationPayload(expectedAccountId, {
				...validPayload,
				scanPriv: CURVE_ORDER.toString(16).padStart(64, "0"),
			});
		}).toThrow("scalar out of range");

		// Invalid scanPriv (scalar = CURVE_ORDER + 1)
		expect(() => {
			validateRegistrationPayload(expectedAccountId, {
				...validPayload,
				scanPriv: (CURVE_ORDER + 1n).toString(16).padStart(64, "0"),
			});
		}).toThrow("scalar out of range");

		// Valid boundary scanPriv (scalar = CURVE_ORDER - 1)
		const maxValidScalarHex = (CURVE_ORDER - 1n).toString(16).padStart(64, "0");
		const maxValidPubPoint = secp256k1.Point.fromPrivateKey(hexToBytes(maxValidScalarHex));
		const maxValidAccountId = computeAccountId(
			network,
			bytesToHex(maxValidPubPoint.toRawBytes(true)),
		);
		const maxValidResult = validateRegistrationPayload(maxValidAccountId, {
			...validPayload,
			scanPriv: maxValidScalarHex,
		});
		expect(maxValidResult.accountId).toBe(maxValidAccountId);

		// Birthday in the future
		expect(() => {
			validateRegistrationPayload(
				expectedAccountId,
				{
					...validPayload,
					birthdayHeight: 5000,
				},
				2000,
			);
		}).toThrow("cannot be ahead of chain tip");
	});

	it("registers, updates, queries status and deletes accounts idempotently", async () => {
		const db = createDatabase(":memory:");
		db.insertBlock({
			height: 1000,
			hash: "00".repeat(32),
			prevHash: "ff".repeat(32),
			timestamp: 1700000000,
		});
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const ctx = { db, kms };

		const regPayload = {
			network,
			scanPriv: scanPrivHex,
			spendPub: spendPubkeyHex,
			labelIndices: [0, 1],
			birthdayHeight: 500,
		};

		// 1. Initial Registration (201 Created)
		const regRes1 = await handleRegisterAccount(
			expectedAccountId,
			regPayload,
			JSON.stringify(regPayload),
			{},
			ctx,
		);
		expect(regRes1.status).toBe(201);
		expect(regRes1.body.accountId).toBe(expectedAccountId);
		expect(regRes1.body.birthdayHeight).toBe(500);

		// Verify stored in DB
		const stored = db.getAccount(expectedAccountId);
		expect(stored).not.toBeNull();
		expect(stored?.scanPubkey).toBe(scanPubkeyHex);
		expect(stored?.labelIndices).toEqual([0, 1]);

		// 2. Idempotent Second Registration (200 OK)
		const regRes2 = await handleRegisterAccount(
			expectedAccountId,
			regPayload,
			JSON.stringify(regPayload),
			{},
			ctx,
		);
		expect(regRes2.status).toBe(200);

		// 3. Status Query
		const statusRes = await handleGetAccountStatus(expectedAccountId, ctx);
		expect(statusRes.status).toBe(200);
		expect(statusRes.body.accountId).toBe(expectedAccountId);
		expect(statusRes.body.birthdayHeight).toBe(500);
		// The wallet reads the labels back, so a PATCH never drops one it does not know locally.
		expect(statusRes.body.labelIndices).toEqual([0, 1]);

		// 4. Update (PATCH): add label and shift birthday backwards to trigger rescan
		const patchPayload = {
			labelIndices: [0, 1, 5],
			birthdayHeight: 200,
		};
		const patchRes = await handleUpdateAccount(expectedAccountId, patchPayload, ctx);
		expect(patchRes.status).toBe(200);
		expect(patchRes.body.labelIndices).toEqual([0, 1, 5]);
		expect(patchRes.body.birthdayHeight).toBe(200);
		expect(patchRes.body.backfillHeight).toBe(200);
		expect(patchRes.body.state).toBe("backfilling");

		// 5. Delete (DELETE)
		const delRes = await handleDeleteAccount(expectedAccountId, ctx);
		expect(delRes.status).toBe(200);
		expect(delRes.body.deleted).toBe(true);

		// Verify account is purged
		expect(db.getAccount(expectedAccountId)).toBeNull();
		db.close();
	});

	it("preserves backfill progress on re-registration unless birthday is explicitly earlier", async () => {
		const db = createDatabase(":memory:");
		db.insertBlock({
			height: 1000,
			hash: "00".repeat(32),
			prevHash: "ff".repeat(32),
			timestamp: 1700000000,
		});
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const ctx = { db, kms };

		const regPayload = {
			network,
			scanPriv: scanPrivHex,
			spendPub: spendPubkeyHex,
			labelIndices: [0],
			birthdayHeight: 500,
		};

		// 1. Initial Registration
		const res1 = await handleRegisterAccount(
			expectedAccountId,
			regPayload,
			JSON.stringify(regPayload),
			{},
			ctx,
		);
		expect(res1.status).toBe(201);
		expect(res1.body.backfillHeight).toBe(500);

		// 2. Simulate backfill worker progressing backfill to tip (1001)
		db.updateAccount(expectedAccountId, { backfillHeight: 1001 });
		expect(db.getAccount(expectedAccountId)?.backfillHeight).toBe(1001);

		// 3. Re-registration with same birthday (500) should NOT reset backfillHeight back to 500
		const res2 = await handleRegisterAccount(
			expectedAccountId,
			regPayload,
			JSON.stringify(regPayload),
			{},
			ctx,
		);
		expect(res2.status).toBe(200);
		expect(res2.body.backfillHeight).toBe(1001);
		expect(res2.body.birthdayHeight).toBe(500);
		expect(res2.body.state).toBe("live");
		expect(db.getAccount(expectedAccountId)?.backfillHeight).toBe(1001);

		// 4. Re-registration with a later birthday (600) should also NOT reset backfillHeight
		const laterPayload = { ...regPayload, birthdayHeight: 600 };
		const res3 = await handleRegisterAccount(
			expectedAccountId,
			laterPayload,
			JSON.stringify(laterPayload),
			{},
			ctx,
		);
		expect(res3.status).toBe(200);
		expect(res3.body.backfillHeight).toBe(1001);
		expect(res3.body.birthdayHeight).toBe(500); // preserves existing earlier birthday

		// 5. Re-registration with an explicitly earlier birthday (300) DOES trigger backfill
		const earlierPayload = { ...regPayload, birthdayHeight: 300 };
		const res4 = await handleRegisterAccount(
			expectedAccountId,
			earlierPayload,
			JSON.stringify(earlierPayload),
			{},
			ctx,
		);
		expect(res4.status).toBe(200);
		expect(res4.body.backfillHeight).toBe(300);
		expect(res4.body.birthdayHeight).toBe(300);
		expect(res4.body.state).toBe("backfilling");
		expect(db.getAccount(expectedAccountId)?.backfillHeight).toBe(300);

		db.close();
	});

	describe("Label Indices Limiting and Birthday Lower Bound Validation", () => {
		it("validateLabelIndices limits and validates labelIndices correctly", () => {
			expect(MAX_LABELS).toBe(100);

			// Rejects non-array
			expect(() => validateLabelIndices("0")).toThrow("labelIndices must be an array");
			expect(() => validateLabelIndices(null)).toThrow("labelIndices must be an array");
			expect(() => validateLabelIndices(123)).toThrow("labelIndices must be an array");

			// Rejects more than MAX_LABELS
			const tooMany = Array.from({ length: 101 }, (_, i) => i);
			expect(() => validateLabelIndices(tooMany)).toThrow("at most 100 integers");

			// Accepts up to 100 labels
			const maxAllowed = Array.from({ length: 100 }, (_, i) => i);
			expect(validateLabelIndices(maxAllowed)).toHaveLength(100);

			// Rejects negative, floats, NaN, strings, > 0x7fffffff
			expect(() => validateLabelIndices([-1])).toThrow(
				"Each labelIndex must be an integer in [0, 2^31-1]",
			);
			expect(() => validateLabelIndices([1.5])).toThrow(
				"Each labelIndex must be an integer in [0, 2^31-1]",
			);
			expect(() => validateLabelIndices([Number.NaN])).toThrow(
				"Each labelIndex must be an integer in [0, 2^31-1]",
			);
			expect(() => validateLabelIndices(["1" as any])).toThrow(
				"Each labelIndex must be an integer in [0, 2^31-1]",
			);
			expect(() => validateLabelIndices([0x80000000])).toThrow(
				"Each labelIndex must be an integer in [0, 2^31-1]",
			);

			// Deduplicates and sorts
			expect(validateLabelIndices([10, 2, 5, 2, 0])).toEqual([0, 2, 5, 10]);
		});

		it("handleUpdateAccount rejects invalid labelIndices with INVALID_PAYLOAD", async () => {
			const db = createDatabase(":memory:");
			db.insertBlock({
				height: 1000,
				hash: "00".repeat(32),
				prevHash: "ff".repeat(32),
				timestamp: 1700000000,
			});
			const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
			const ctx = { db, kms };

			const regPayload = {
				network,
				scanPriv: scanPrivHex,
				spendPub: spendPubkeyHex,
				labelIndices: [0],
				birthdayHeight: 500,
			};
			await handleRegisterAccount(
				expectedAccountId,
				regPayload,
				JSON.stringify(regPayload),
				{},
				ctx,
			);

			// Reject non-array
			const resBadType = await handleUpdateAccount(
				expectedAccountId,
				{ labelIndices: "not_array" },
				ctx,
			);
			expect(resBadType.status).toBe(400);
			expect(resBadType.body.error.code).toBe("INVALID_PAYLOAD");

			// Reject > 100 labels
			const resTooMany = await handleUpdateAccount(
				expectedAccountId,
				{ labelIndices: Array.from({ length: 101 }, (_, i) => i) },
				ctx,
			);
			expect(resTooMany.status).toBe(400);
			expect(resTooMany.body.error.code).toBe("INVALID_PAYLOAD");

			// Reject negative label index
			const resNegative = await handleUpdateAccount(expectedAccountId, { labelIndices: [-5] }, ctx);
			expect(resNegative.status).toBe(400);
			expect(resNegative.body.error.code).toBe("INVALID_PAYLOAD");

			// Accepts valid and deduplicates/sorts
			const resOk = await handleUpdateAccount(expectedAccountId, { labelIndices: [7, 3, 3] }, ctx);
			expect(resOk.status).toBe(200);
			expect(resOk.body.labelIndices).toEqual([3, 7]);

			db.close();
		});

		it("validateRegistrationPayload enforces lower bound for birthdayHeight", () => {
			const mainnetPayload = {
				network: "liquid-mainnet",
				scanPriv: scanPrivHex,
				spendPub: spendPubkeyHex,
				labelIndices: [0],
				birthdayHeight: 3399999, // below activation 3400000
			};
			const mainnetAccountId = computeAccountId("liquid-mainnet", scanPubkeyHex);

			// Tip is 3500000 (past activation)
			expect(() => {
				validateRegistrationPayload(mainnetAccountId, mainnetPayload, 3500000);
			}).toThrow("birthdayHeight below indexed range (min 3400000)");

			// birthdayHeight: 0 is rejected
			expect(() => {
				validateRegistrationPayload(
					mainnetAccountId,
					{ ...mainnetPayload, birthdayHeight: 0 },
					3500000,
				);
			}).toThrow("birthdayHeight below indexed range (min 3400000)");

			// Exactly activation height passes
			const validActivation = validateRegistrationPayload(
				mainnetAccountId,
				{ ...mainnetPayload, birthdayHeight: 3400000 },
				3500000,
			);
			expect(validActivation.birthdayHeight).toBe(3400000);

			// startHeight above activation is enforced
			expect(() => {
				validateRegistrationPayload(
					mainnetAccountId,
					{ ...mainnetPayload, birthdayHeight: 3410000 },
					3600000,
					3500000, // startHeight = 3500000
				);
			}).toThrow("birthdayHeight below indexed range (min 3500000)");
		});

		it("handleUpdateAccount enforces lower bound on birthdayHeight", async () => {
			const db = createDatabase(":memory:");
			db.insertBlock({
				height: 3500000,
				hash: "00".repeat(32),
				prevHash: "ff".repeat(32),
				timestamp: 1700000000,
			});
			const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
			const ctx = { db, kms };
			const mainnetAccountId = computeAccountId("liquid-mainnet", scanPubkeyHex);

			const regPayload = {
				network: "liquid-mainnet",
				scanPriv: scanPrivHex,
				spendPub: spendPubkeyHex,
				labelIndices: [0],
				birthdayHeight: 3450000,
			};
			await handleRegisterAccount(
				mainnetAccountId,
				regPayload,
				JSON.stringify(regPayload),
				{},
				ctx,
			);

			// Updating birthday to 0 or below 3400000 is rejected with 400 INVALID_BIRTHDAY
			const resZero = await handleUpdateAccount(mainnetAccountId, { birthdayHeight: 0 }, ctx);
			expect(resZero.status).toBe(400);
			expect(resZero.body.error.code).toBe("INVALID_BIRTHDAY");
			expect(resZero.body.error.message).toContain(
				"birthdayHeight below indexed range (min 3400000)",
			);

			const resBelowActivation = await handleUpdateAccount(
				mainnetAccountId,
				{ birthdayHeight: 3300000 },
				ctx,
			);
			expect(resBelowActivation.status).toBe(400);
			expect(resBelowActivation.body.error.code).toBe("INVALID_BIRTHDAY");

			// Updating birthday to >= 3400000 succeeds
			const resOk = await handleUpdateAccount(mainnetAccountId, { birthdayHeight: 3410000 }, ctx);
			expect(resOk.status).toBe(200);
			expect(resOk.body.birthdayHeight).toBe(3410000);

			db.close();
		});
	});
});
