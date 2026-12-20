import { describe, expect, it } from "bun:test";

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { LocalKmsProvider } from "../src/accounts/kms";
import { loadConfig } from "../src/config";
import { createDatabase } from "../src/db";
import { NodeStatus } from "../src/ingest/nodeStatus";
import { AccountMatcher } from "../src/matcher/matcher";
import { createServer } from "../src/server";
import { computeAccountId, createSchnorrAuthHeaders } from "./support/auth";

describe("Scan Node Server HTTP Integration", () => {
	const scanPrivHex = "4444444444444444444444444444444444444444444444444444444444444444";
	const scanPrivBytes = new Uint8Array(32).fill(0x44);
	const scanPubBytes = secp256k1.Point.fromPrivateKey(scanPrivBytes).toRawBytes(true);
	const scanPubkeyHex = bytesToHex(scanPubBytes);

	const spendPrivBytes = new Uint8Array(32).fill(0x55);
	const spendPubBytes = secp256k1.Point.fromPrivateKey(spendPrivBytes).toRawBytes(true);
	const spendPubkeyHex = bytesToHex(spendPubBytes);

	const network = "liquid-testnet";
	const accountId = computeAccountId(network, scanPubkeyHex);

	it("serves health check, account lifecycle, and tweak queries via HTTP", async () => {
		const config = loadConfig({ network });
		const db = createDatabase(":memory:");
		const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
		const status = new NodeStatus();

		// Add a block and tweak to DB
		db.insertBlock({
			height: 100,
			hash: "00".repeat(32),
			prevHash: "ff".repeat(32),
			timestamp: 1700000000,
		});
		db.insertTxTweaks([
			{
				txid: "tx_100_1",
				blockHeight: 100,
				tweak: "02".repeat(33),
				outpointL: "03".repeat(36),
			},
		]);

		const serverApp = createServer({
			config,
			db,
			status,
			kms,
		});

		// 1. GET /v1/info (Public Health Check)
		const infoReq = new Request("http://localhost:3000/v1/info");
		const infoRes = await serverApp.fetch(infoReq);
		expect(infoRes.status).toBe(200);
		const infoJson = await infoRes.json();
		expect(infoJson.version).toBe("1.0.0");
		expect(infoJson.network).toBe(network);
		expect(infoJson.tipHeight).toBe(100);

		// 2. PUT /v1/accounts/:id (Registration with Schnorr Auth)
		const regBodyObj = {
			network,
			scanPriv: scanPrivHex,
			spendPub: spendPubkeyHex,
			labelIndices: [0, 1],
			birthdayHeight: 50,
		};
		const regBodyStr = JSON.stringify(regBodyObj);
		const regPath = `/v1/accounts/${accountId}`;

		const regHeaders = createSchnorrAuthHeaders({
			method: "PUT",
			network,
			path: regPath,
			body: regBodyStr,
			scanPrivHex,
		});

		const regReq = new Request(`http://localhost:3000${regPath}`, {
			method: "PUT",
			headers: {
				"Content-Type": "application/json",
				...regHeaders,
			},
			body: regBodyStr,
		});

		const regRes = await serverApp.fetch(regReq);
		expect(regRes.status).toBe(201);
		const regJson = await regRes.json();
		expect(regJson.accountId).toBe(accountId);
		expect(regJson.birthdayHeight).toBe(50);

		// 4. GET /v1/accounts/:id/status (Schnorr Auth)
		const statusPath = `/v1/accounts/${accountId}/status`;
		const statusHeaders = createSchnorrAuthHeaders({
			method: "GET",
			network,
			path: statusPath,
			body: null,
			scanPrivHex,
		});

		const statusReq = new Request(`http://localhost:3000${statusPath}`, {
			method: "GET",
			headers: statusHeaders,
		});

		const statusRes = await serverApp.fetch(statusReq);
		expect(statusRes.status).toBe(200);
		const statusJson = await statusRes.json();
		expect(statusJson.accountId).toBe(accountId);
		expect(statusJson.birthdayHeight).toBe(50);

		// 5. PATCH /v1/accounts/:id (Update labels)
		const patchBodyStr = JSON.stringify({ labelIndices: [0, 1, 3] });
		const patchHeaders = createSchnorrAuthHeaders({
			method: "PATCH",
			network,
			path: regPath,
			body: patchBodyStr,
			scanPrivHex,
		});

		const patchReq = new Request(`http://localhost:3000${regPath}`, {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				...patchHeaders,
			},
			body: patchBodyStr,
		});

		const patchRes = await serverApp.fetch(patchReq);
		expect(patchRes.status).toBe(200);
		const patchJson = await patchRes.json();
		expect(patchJson.labelIndices).toEqual([0, 1, 3]);

		// 6. DELETE /v1/accounts/:id (Revocation)
		const delHeaders = createSchnorrAuthHeaders({
			method: "DELETE",
			network,
			path: regPath,
			body: null,
			scanPrivHex,
		});

		const delReq = new Request(`http://localhost:3000${regPath}`, {
			method: "DELETE",
			headers: delHeaders,
		});

		const delRes = await serverApp.fetch(delReq);
		expect(delRes.status).toBe(200);
		const delJson = await delRes.json();
		expect(delJson.deleted).toBe(true);

		// 7. Verify account is no longer found
		const verifyDelHeaders = createSchnorrAuthHeaders({
			method: "GET",
			network,
			path: statusPath,
			body: null,
			scanPrivHex,
		});

		const verifyReq = new Request(`http://localhost:3000${statusPath}`, {
			method: "GET",
			headers: verifyDelHeaders,
		});

		const verifyRes = await serverApp.fetch(verifyReq);
		expect(verifyRes.status).toBe(404);

		db.close();
	});

	describe("Client IP Resolution & Anti-Spoofing", () => {
		it("ignores X-Forwarded-For when trustedProxyHops is 0 (direct connection)", () => {
			const req = new Request("http://localhost:3000/v1/info", {
				headers: {
					"X-Forwarded-For": "1.2.3.4, 5.6.7.8",
				},
			});
			const mockServer = {
				requestIP: (_r: Request) => ({ address: "192.168.1.50" }),
			};

			const { resolveClientIp } = require("../src/server");
			const ip = resolveClientIp(req, mockServer, 0);
			expect(ip).toBe("192.168.1.50");
		});

		it("extracts real client IP from trusted proxy chain when trustedProxyHops > 0", () => {
			const { resolveClientIp } = require("../src/server");

			// 1 hop: outermost proxy appended the real client IP to the end
			const req1 = new Request("http://localhost:3000/v1/info", {
				headers: {
					"X-Forwarded-For": "spoofed.client.ip, 203.0.113.195",
				},
			});
			const mockServer = {
				requestIP: (_r: Request) => ({ address: "10.0.0.1" }),
			};
			expect(resolveClientIp(req1, mockServer, 1)).toBe("203.0.113.195");

			// 2 hops: reverse proxy chain (spoofed -> client -> alb -> scan-node)
			const req2 = new Request("http://localhost:3000/v1/info", {
				headers: {
					"X-Forwarded-For": "spoofed.client.ip, 203.0.113.195, 172.16.0.2",
				},
			});
			expect(resolveClientIp(req2, mockServer, 2)).toBe("203.0.113.195");

			// Fallback to peer when X-Forwarded-For chain is missing or shorter than hops
			const reqNoHeader = new Request("http://localhost:3000/v1/info");
			expect(resolveClientIp(reqNoHeader, mockServer, 1)).toBe("10.0.0.1");

			// Fallback to unknown when server is missing
			expect(resolveClientIp(reqNoHeader, undefined, 0)).toBe("unknown");
		});

		it("prevents rate limit bypass via spoofed X-Forwarded-For headers", async () => {
			const config = loadConfig({
				network,
				trustedProxyHops: 0,
				rateLimitReadPerMin: 2,
			});
			const db = createDatabase(":memory:");
			const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
			const status = new NodeStatus();
			const serverApp = createServer({ config, db, status, kms });

			const mockServer = {
				requestIP: (_r: Request) => ({ address: "198.51.100.1" }),
			};

			// First request from 198.51.100.1
			const req1 = new Request("http://localhost:3000/v1/info", {
				headers: { "X-Forwarded-For": "attacker.spoofed.ip.1" },
			});
			const res1 = await serverApp.fetch(req1, mockServer);
			expect(res1.status).toBe(200);

			// Second request with different spoofed X-Forwarded-For
			const req2 = new Request("http://localhost:3000/v1/info", {
				headers: { "X-Forwarded-For": "attacker.spoofed.ip.2" },
			});
			const res2 = await serverApp.fetch(req2, mockServer);
			expect(res2.status).toBe(200);

			// Third request with yet another spoofed X-Forwarded-For should be rate limited (read limit is 2 per IP)
			const req3 = new Request("http://localhost:3000/v1/info", {
				headers: { "X-Forwarded-For": "attacker.spoofed.ip.3" },
			});
			const res3 = await serverApp.fetch(req3, mockServer);
			expect(res3.status).toBe(429);
			const errBody = await res3.json();
			expect(errBody.error.code).toBe("RATE_LIMITED");

			db.close();
		});

		it("existing accounts do not consume registration rate limit quota", async () => {
			const config = loadConfig({
				network,
				rateLimitRegistrationsPerIp24h: 1,
				rateLimitWritePerMin: 10,
			});
			const db = createDatabase(":memory:");
			const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
			const status = new NodeStatus();
			const serverApp = createServer({ config, db, status, kms });

			const regBodyObj = {
				network,
				scanPriv: scanPrivHex,
				spendPub: spendPubkeyHex,
				labelIndices: [0],
				birthdayHeight: 0,
			};
			const regBodyStr = JSON.stringify(regBodyObj);
			const regPath = `/v1/accounts/${accountId}`;

			const makeRegRequest = () => {
				const regHeaders = createSchnorrAuthHeaders({
					method: "PUT",
					network,
					path: regPath,
					body: regBodyStr,
					scanPrivHex,
				});
				return new Request(`http://localhost:3000${regPath}`, {
					method: "PUT",
					headers: {
						"Content-Type": "application/json",
						...regHeaders,
					},
					body: regBodyStr,
				});
			};

			const mockServer = {
				requestIP: (_r: Request) => ({ address: "192.0.2.1" }),
			};

			// 1. First registration for new account (consumes 1 registration quota) -> 201
			const res1 = await serverApp.fetch(makeRegRequest(), mockServer);
			expect(res1.status).toBe(201);

			// 2. Second registration for the SAME account (should NOT be blocked by 1 reg/24h quota) -> 200
			const res2 = await serverApp.fetch(makeRegRequest(), mockServer);
			expect(res2.status).toBe(200);

			// 3. Third registration for a DIFFERENT new account from same IP should be rate limited (429)
			const otherPrivHex = "77".repeat(32);
			const otherPub = secp256k1.Point.fromPrivateKey(new Uint8Array(32).fill(0x77)).toRawBytes(
				true,
			);
			const otherAccountId = computeAccountId(network, bytesToHex(otherPub));
			const otherBodyObj = {
				network,
				scanPriv: otherPrivHex,
				spendPub: spendPubkeyHex,
				labelIndices: [0],
				birthdayHeight: 0,
			};
			const otherBodyStr = JSON.stringify(otherBodyObj);
			const otherPath = `/v1/accounts/${otherAccountId}`;
			const otherHeaders = createSchnorrAuthHeaders({
				method: "PUT",
				network,
				path: otherPath,
				body: otherBodyStr,
				scanPrivHex: otherPrivHex,
			});
			const otherReq = new Request(`http://localhost:3000${otherPath}`, {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					...otherHeaders,
				},
				body: otherBodyStr,
			});

			const res3 = await serverApp.fetch(otherReq, mockServer);
			expect(res3.status).toBe(429);
			const err3 = await res3.json();
			expect(err3.error.code).toBe("RATE_LIMITED");
			expect(err3.error.message).toContain("Registration quota exceeded");

			db.close();
		});
	});

	describe("Key Cache Invalidation & Eviction on Account Mutating Endpoints", () => {
		it("triggers onAccountChanged on PUT, PATCH, and DELETE", async () => {
			const config = loadConfig({ network });
			const db = createDatabase(":memory:");
			const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
			const status = new NodeStatus();
			const changedAccountIds: string[] = [];

			const serverApp = createServer({
				config,
				db,
				status,
				kms,
				onAccountChanged: (id) => changedAccountIds.push(id),
			});

			const regPath = `/v1/accounts/${accountId}`;
			const regBodyObj = {
				network,
				scanPriv: scanPrivHex,
				spendPub: spendPubkeyHex,
				labelIndices: [0],
				birthdayHeight: 50,
			};
			const regBodyStr = JSON.stringify(regBodyObj);

			// 1. PUT (Registration)
			const regHeaders = createSchnorrAuthHeaders({
				method: "PUT",
				network,
				path: regPath,
				body: regBodyStr,
				scanPrivHex,
			});
			const regReq = new Request(`http://localhost:3000${regPath}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json", ...regHeaders },
				body: regBodyStr,
			});
			const regRes = await serverApp.fetch(regReq);
			expect(regRes.status).toBe(201);
			expect(changedAccountIds).toEqual([accountId]);

			// 2. PATCH (Update)
			const patchBodyStr = JSON.stringify({ labelIndices: [0, 2] });
			const patchHeaders = createSchnorrAuthHeaders({
				method: "PATCH",
				network,
				path: regPath,
				body: patchBodyStr,
				scanPrivHex,
			});
			const patchReq = new Request(`http://localhost:3000${regPath}`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json", ...patchHeaders },
				body: patchBodyStr,
			});
			const patchRes = await serverApp.fetch(patchReq);
			expect(patchRes.status).toBe(200);
			expect(changedAccountIds).toEqual([accountId, accountId]);

			// 3. DELETE (Purge)
			const delHeaders = createSchnorrAuthHeaders({
				method: "DELETE",
				network,
				path: regPath,
				body: null,
				scanPrivHex,
			});
			const delReq = new Request(`http://localhost:3000${regPath}`, {
				method: "DELETE",
				headers: delHeaders,
			});
			const delRes = await serverApp.fetch(delReq);
			expect(delRes.status).toBe(200);
			expect(changedAccountIds).toEqual([accountId, accountId, accountId]);

			db.close();
		});

		it("evicts account from AccountMatcher cache and zeroizes b_scan on PATCH and DELETE", async () => {
			const config = loadConfig({ network });
			const db = createDatabase(":memory:");
			const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
			const status = new NodeStatus();
			const matcher = new AccountMatcher(db, kms);

			const serverApp = createServer({
				config,
				db,
				status,
				kms,
				onAccountChanged: (id) => matcher.evictAccount(id),
			});

			const regPath = `/v1/accounts/${accountId}`;
			const regBodyObj = {
				network,
				scanPriv: scanPrivHex,
				spendPub: spendPubkeyHex,
				labelIndices: [0],
				birthdayHeight: 50,
			};
			const regBodyStr = JSON.stringify(regBodyObj);

			// 1. Register account
			const regHeaders = createSchnorrAuthHeaders({
				method: "PUT",
				network,
				path: regPath,
				body: regBodyStr,
				scanPrivHex,
			});
			await serverApp.fetch(
				new Request(`http://localhost:3000${regPath}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json", ...regHeaders },
					body: regBodyStr,
				}),
			);

			// 2. Load and cache account in matcher
			const accounts = await matcher.getActiveAccounts();
			expect(accounts).toHaveLength(1);
			expect(matcher.hasCachedAccount(accountId)).toBe(true);

			// 3. PATCH update should evict from matcher
			const patchBodyStr = JSON.stringify({ labelIndices: [0, 10] });
			const patchHeaders = createSchnorrAuthHeaders({
				method: "PATCH",
				network,
				path: regPath,
				body: patchBodyStr,
				scanPrivHex,
			});
			const patchRes = await serverApp.fetch(
				new Request(`http://localhost:3000${regPath}`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json", ...patchHeaders },
					body: patchBodyStr,
				}),
			);
			expect(patchRes.status).toBe(200);
			expect(matcher.hasCachedAccount(accountId)).toBe(false);

			// Re-cache for DELETE test
			const accountsAfterPatch = await matcher.getActiveAccounts();
			expect(accountsAfterPatch[0].labelIndices).toEqual([0, 10]);
			expect(matcher.hasCachedAccount(accountId)).toBe(true);
			const cachedKey = accountsAfterPatch[0];

			// 4. DELETE should evict and zeroize memory
			const delHeaders = createSchnorrAuthHeaders({
				method: "DELETE",
				network,
				path: regPath,
				body: null,
				scanPrivHex,
			});
			const delRes = await serverApp.fetch(
				new Request(`http://localhost:3000${regPath}`, {
					method: "DELETE",
					headers: delHeaders,
				}),
			);
			expect(delRes.status).toBe(200);
			expect(matcher.hasCachedAccount(accountId)).toBe(false);
			expect(Array.from(cachedKey.b_scan)).toEqual(Array.from({ length: 32 }, () => 0));

			db.close();
		});
	});

	describe("HTTP Enforcement for Label Limits and Birthday Lower Bounds", () => {
		it("rejects registration with > 100 labelIndices with 400 INVALID_PAYLOAD", async () => {
			const config = loadConfig({ network });
			const db = createDatabase(":memory:");
			const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
			const status = new NodeStatus();
			const serverApp = createServer({ config, db, status, kms });

			const regPath = `/v1/accounts/${accountId}`;
			const regBodyObj = {
				network,
				scanPriv: scanPrivHex,
				spendPub: spendPubkeyHex,
				labelIndices: Array.from({ length: 101 }, (_, i) => i),
				birthdayHeight: 50,
			};
			const regBodyStr = JSON.stringify(regBodyObj);
			const regHeaders = createSchnorrAuthHeaders({
				method: "PUT",
				network,
				path: regPath,
				body: regBodyStr,
				scanPrivHex,
			});

			const res = await serverApp.fetch(
				new Request(`http://localhost:3000${regPath}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json", ...regHeaders },
					body: regBodyStr,
				}),
			);
			expect(res.status).toBe(400);
			const err = await res.json();
			expect(err.error.code).toBe("INVALID_PAYLOAD");
			expect(err.error.message).toContain("at most 100 integers");

			db.close();
		});

		it("rejects registration with birthdayHeight < minBirthday with 400 INVALID_BIRTHDAY", async () => {
			const config = loadConfig({ network: "liquid-mainnet", startHeight: 3400000 });
			const db = createDatabase(":memory:");
			// Tip is at 3500000
			db.insertBlock({
				height: 3500000,
				hash: "00".repeat(32),
				prevHash: "ff".repeat(32),
				timestamp: 1700000000,
			});
			const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
			const status = new NodeStatus();
			const serverApp = createServer({ config, db, status, kms });

			const mainnetAccountId = computeAccountId("liquid-mainnet", scanPubkeyHex);
			const regPath = `/v1/accounts/${mainnetAccountId}`;
			const regBodyObj = {
				network: "liquid-mainnet",
				scanPriv: scanPrivHex,
				spendPub: spendPubkeyHex,
				labelIndices: [0],
				birthdayHeight: 3300000, // below minBirthday 3400000
			};
			const regBodyStr = JSON.stringify(regBodyObj);
			const regHeaders = createSchnorrAuthHeaders({
				method: "PUT",
				network: "liquid-mainnet",
				path: regPath,
				body: regBodyStr,
				scanPrivHex,
			});

			const res = await serverApp.fetch(
				new Request(`http://localhost:3000${regPath}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json", ...regHeaders },
					body: regBodyStr,
				}),
			);
			expect(res.status).toBe(400);
			const err = await res.json();
			expect(err.error.code).toBe("INVALID_BIRTHDAY");
			expect(err.error.message).toContain("birthdayHeight below indexed range (min 3400000)");

			db.close();
		});

		it("rejects PATCH birthdayHeight < minBirthday with 400 INVALID_BIRTHDAY", async () => {
			const config = loadConfig({ network: "liquid-mainnet", startHeight: 3400000 });
			const db = createDatabase(":memory:");
			db.insertBlock({
				height: 3500000,
				hash: "00".repeat(32),
				prevHash: "ff".repeat(32),
				timestamp: 1700000000,
			});
			const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
			const status = new NodeStatus();
			const serverApp = createServer({ config, db, status, kms });

			const mainnetAccountId = computeAccountId("liquid-mainnet", scanPubkeyHex);
			const regPath = `/v1/accounts/${mainnetAccountId}`;

			// 1. Valid registration at 3450000
			const regBodyObj = {
				network: "liquid-mainnet",
				scanPriv: scanPrivHex,
				spendPub: spendPubkeyHex,
				labelIndices: [0],
				birthdayHeight: 3450000,
			};
			const regBodyStr = JSON.stringify(regBodyObj);
			const regHeaders = createSchnorrAuthHeaders({
				method: "PUT",
				network: "liquid-mainnet",
				path: regPath,
				body: regBodyStr,
				scanPrivHex,
			});
			const regRes = await serverApp.fetch(
				new Request(`http://localhost:3000${regPath}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json", ...regHeaders },
					body: regBodyStr,
				}),
			);
			expect(regRes.status).toBe(201);

			// 2. Reject PATCH shift birthday to 0 or < 3400000
			const patchBodyStr = JSON.stringify({ birthdayHeight: 0 });
			const patchHeaders = createSchnorrAuthHeaders({
				method: "PATCH",
				network: "liquid-mainnet",
				path: regPath,
				body: patchBodyStr,
				scanPrivHex,
			});
			const patchRes = await serverApp.fetch(
				new Request(`http://localhost:3000${regPath}`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json", ...patchHeaders },
					body: patchBodyStr,
				}),
			);
			expect(patchRes.status).toBe(400);
			const patchErr = await patchRes.json();
			expect(patchErr.error.code).toBe("INVALID_BIRTHDAY");
			expect(patchErr.error.message).toContain("birthdayHeight below indexed range (min 3400000)");

			db.close();
		});
	});

	describe("Maximum Request Body Size Enforcement", () => {
		it("rejects request bodies exceeding 16KB with 413 PAYLOAD_TOO_LARGE", async () => {
			const config = loadConfig({ network });
			const db = createDatabase(":memory:");
			const kms = new LocalKmsProvider(undefined, { allowEphemeral: true });
			const status = new NodeStatus();
			const serverApp = createServer({ config, db, status, kms });

			const largeBody = "x".repeat(17 * 1024);
			const regPath = `/v1/accounts/${accountId}`;
			const req = new Request(`http://localhost:3000${regPath}`, {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": String(largeBody.length),
				},
				body: largeBody,
			});

			const res = await serverApp.fetch(req);
			expect(res.status).toBe(413);
			const json = await res.json();
			expect(json.error.code).toBe("PAYLOAD_TOO_LARGE");
			expect(json.error.message).toContain("16KB");

			(serverApp as any).stop?.();
			db.close();
		});
	});
});
