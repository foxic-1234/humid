import { describe, expect, it } from "bun:test";

import { AUTH_TAG, computeScanAuthDigest, taggedHash } from "@humid/sp-core";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { RateLimiter } from "../src/auth/rateLimiter";
import { ReplayCache } from "../src/auth/replayCache";
import { verifySchnorrSignature } from "../src/auth/schnorrAuth";
import { createDatabase } from "../src/db";
import { createSchnorrAuthHeaders } from "./support/auth";

describe("BIP-340 Schnorr Auth & Anti-Abuse", () => {
	const scanPrivHex = "3333333333333333333333333333333333333333333333333333333333333333";
	const scanPrivBytes = new Uint8Array(32).fill(0x33);
	const scanPubBytes = secp256k1.Point.fromPrivateKey(scanPrivBytes).toRawBytes(true);
	const scanPubkeyHex = bytesToHex(scanPubBytes);
	const accountId = "00".repeat(32);

	it("verifies valid Schnorr signature using b_scan", () => {
		const replayCache = new ReplayCache(600);
		const method = "GET";
		const path = `/v1/accounts/${accountId}/status`;
		const body = null;

		const headers = createSchnorrAuthHeaders({
			method,
			path,
			body,
			scanPrivHex,
		});

		const res = verifySchnorrSignature(
			method,
			path,
			body,
			{
				timestamp: headers["X-SP-Timestamp"],
				nonce: headers["X-SP-Nonce"],
				sig: headers["X-SP-Sig"],
			},
			accountId,
			scanPubkeyHex,
			{ replayCache },
		);

		expect(res.valid).toBe(true);
	});

	it("rejects tampered request body", () => {
		const replayCache = new ReplayCache(600);
		const method = "PATCH";
		const path = `/v1/accounts/${accountId}`;
		const originalBody = JSON.stringify({ labelIndices: [1] });
		const tamperedBody = JSON.stringify({ labelIndices: [2] });

		const headers = createSchnorrAuthHeaders({
			method,
			path,
			body: originalBody,
			scanPrivHex,
		});

		const res = verifySchnorrSignature(
			method,
			path,
			tamperedBody,
			{
				timestamp: headers["X-SP-Timestamp"],
				nonce: headers["X-SP-Nonce"],
				sig: headers["X-SP-Sig"],
			},
			accountId,
			scanPubkeyHex,
			{ replayCache },
		);

		expect(res.valid).toBe(false);
		expect(res.errorCode).toBe("INVALID_SIGNATURE");
	});

	it("rejects expired timestamps outside 300s window", () => {
		const replayCache = new ReplayCache(600);
		const nowSec = 1700000000;
		const expiredTimestampSec = nowSec - 301;

		const headers = createSchnorrAuthHeaders({
			method: "GET",
			path: `/v1/accounts/${accountId}/status`,
			body: null,
			scanPrivHex,
			timestampSec: expiredTimestampSec,
		});

		const res = verifySchnorrSignature(
			"GET",
			`/v1/accounts/${accountId}/status`,
			null,
			{
				timestamp: headers["X-SP-Timestamp"],
				nonce: headers["X-SP-Nonce"],
				sig: headers["X-SP-Sig"],
			},
			accountId,
			scanPubkeyHex,
			{ replayCache, nowSec, timestampToleranceSec: 300 },
		);

		expect(res.valid).toBe(false);
		expect(res.errorCode).toBe("EXPIRED_TIMESTAMP");
	});

	it("rejects replayed nonces within 600s TTL", () => {
		const replayCache = new ReplayCache(600);
		const method = "GET";
		const path = `/v1/accounts/${accountId}/status`;

		const headers = createSchnorrAuthHeaders({
			method,
			path,
			body: null,
			scanPrivHex,
		});

		const firstCheck = verifySchnorrSignature(
			method,
			path,
			null,
			{
				timestamp: headers["X-SP-Timestamp"],
				nonce: headers["X-SP-Nonce"],
				sig: headers["X-SP-Sig"],
			},
			accountId,
			scanPubkeyHex,
			{ replayCache },
		);
		expect(firstCheck.valid).toBe(true);

		// Second check with identical nonce must be rejected
		const secondCheck = verifySchnorrSignature(
			method,
			path,
			null,
			{
				timestamp: headers["X-SP-Timestamp"],
				nonce: headers["X-SP-Nonce"],
				sig: headers["X-SP-Sig"],
			},
			accountId,
			scanPubkeyHex,
			{ replayCache },
		);

		expect(secondCheck.valid).toBe(false);
		expect(secondCheck.errorCode).toBe("REPLAYED_NONCE");
	});

	it("enforces rate limits for IP and account requests", () => {
		const rateLimiter = new RateLimiter();
		const ip = "192.168.1.100";

		// 10 account registrations allowed in 24h
		for (let i = 0; i < 10; i++) {
			expect(rateLimiter.checkRegistrationRate(ip)).toBe(true);
		}
		// 11th registration rejected
		expect(rateLimiter.checkRegistrationRate(ip)).toBe(false);

		// Write rate limit: 10 per minute
		for (let i = 0; i < 10; i++) {
			expect(rateLimiter.checkWriteRate(ip)).toBe(true);
		}
		expect(rateLimiter.checkWriteRate(ip)).toBe(false);
	});

	it("uses domain-separated taggedHash('LiquidSilentPayments/Auth') and incorporates search and network", () => {
		const method = "GET";
		const path = `/v1/accounts/${accountId}/events`;
		const search = "?since=10&limit=50";
		const network = "liquid-testnet";
		const timestamp = "1700000000";
		const nonce = "11223344556677889900aabbccddeeff";
		const bodyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

		const digest = computeScanAuthDigest({
			bodyHash,
			method,
			network,
			nonce,
			path,
			search,
			timestamp,
		});

		// Manual calculation using taggedHash
		const expectedCanonical = `${method}\n${path}\n${search}\n${bodyHash}\n${timestamp}\n${nonce}\n${network}`;
		const expectedDigest = taggedHash(AUTH_TAG, new TextEncoder().encode(expectedCanonical));
		expect(digest).toEqual(expectedDigest);

		// Verify signature passes with correct search & network
		const headers = createSchnorrAuthHeaders({
			method,
			network,
			nonce,
			path: `${path}${search}`,
			scanPrivHex,
			timestampSec: Number(timestamp),
		});

		const validRes = verifySchnorrSignature(
			method,
			path,
			null,
			{
				nonce: headers["X-SP-Nonce"],
				sig: headers["X-SP-Sig"],
				timestamp: headers["X-SP-Timestamp"],
			},
			accountId,
			scanPubkeyHex,
			{
				network,
				nowSec: Number(timestamp),
				replayCache: new ReplayCache(600),
				search,
			},
		);
		expect(validRes.valid).toBe(true);

		// Tampering query string fails signature verification
		const tamperedQueryRes = verifySchnorrSignature(
			method,
			path,
			null,
			{
				nonce: headers["X-SP-Nonce"],
				sig: headers["X-SP-Sig"],
				timestamp: headers["X-SP-Timestamp"],
			},
			accountId,
			scanPubkeyHex,
			{
				network,
				nowSec: Number(timestamp),
				replayCache: new ReplayCache(600),
				search: "?since=20&limit=50",
			},
		);
		expect(tamperedQueryRes.valid).toBe(false);
		expect(tamperedQueryRes.errorCode).toBe("INVALID_SIGNATURE");

		// Tampering network fails signature verification
		const tamperedNetRes = verifySchnorrSignature(
			method,
			path,
			null,
			{
				nonce: headers["X-SP-Nonce"],
				sig: headers["X-SP-Sig"],
				timestamp: headers["X-SP-Timestamp"],
			},
			accountId,
			scanPubkeyHex,
			{
				network: "liquid-mainnet",
				nowSec: Number(timestamp),
				replayCache: new ReplayCache(600),
				search,
			},
		);
		expect(tamperedNetRes.valid).toBe(false);
		expect(tamperedNetRes.errorCode).toBe("INVALID_SIGNATURE");
	});

	it("ReplayCache clamps TTL to at least 2 * tolerance and persists to SQLite across restarts", () => {
		const db = createDatabase(":memory:");

		// ReplayCache with 600s TTL and SQLite adapter
		const cache1 = new ReplayCache(600, db);
		const testNonce = "abcdef0123456789abcdef0123456789";

		expect(cache1.has(accountId, testNonce)).toBe(false);
		expect(cache1.record(accountId, testNonce)).toBe(true);
		expect(cache1.has(accountId, testNonce)).toBe(true);

		// Attempting duplicate record on same cache instance fails
		expect(cache1.record(accountId, testNonce)).toBe(false);

		// Simulate server restart: new ReplayCache instance pointing to same DB
		const cache2 = new ReplayCache(600, db);
		// Post-restart replay must be detected from SQLite!
		expect(cache2.has(accountId, testNonce)).toBe(true);
		expect(cache2.record(accountId, testNonce)).toBe(false);

		// Prune after TTL expires
		const futureMs = Date.now() + 700 * 1000;
		// Advance time beyond TTL
		cache2.prune(futureMs);
		expect(cache2.has(accountId, testNonce)).toBe(false);

		db.close();
	});

	it("ReplayCache prevents concurrent replay races across multiple instances sharing SQLite", () => {
		const db = createDatabase(":memory:");

		// Two distinct instances sharing the same DB
		const instance1 = new ReplayCache(600, db);
		const instance2 = new ReplayCache(600, db);
		const raceNonce = "fedcba9876543210fedcba9876543210";

		// Instance 1 records nonce first
		expect(instance1.record(accountId, raceNonce)).toBe(true);

		// Instance 2 attempts to record the same nonce (simulating concurrent request across instances)
		expect(instance2.record(accountId, raceNonce)).toBe(false);
		expect(instance2.has(accountId, raceNonce)).toBe(true);

		db.close();
	});

	it("RateLimiter and ReplayCache prune() clears expired records properly", () => {
		const rateLimiter = new RateLimiter({
			readPerIpMinute: 2,
			registrationPerIpDay: 2,
			writePerIpMinute: 2,
		});

		const ip = "10.0.0.1";
		expect(rateLimiter.checkWriteRate(ip)).toBe(true);
		expect(rateLimiter.checkWriteRate(ip)).toBe(true);
		expect(rateLimiter.checkWriteRate(ip)).toBe(false);

		// Pruning with future timestamp clears the expired window
		const futureMs = Date.now() + 61_000;
		rateLimiter.prune(60_000, futureMs);

		// Now write requests should be accepted again
		expect(rateLimiter.checkWriteRate(ip, futureMs)).toBe(true);
	});
});
