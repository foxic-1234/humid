import { describe, expect, it } from "bun:test";

import { sanitize, SanitizedLogger } from "../src/logger/sanitizedLogger";

describe("SanitizedLogger & Data Redaction", () => {
	it("redacts sensitive fields like scanPriv, dek, and keys in objects", () => {
		const sensitiveData = {
			network: "liquid-testnet",
			scanPriv: "1111111111111111111111111111111111111111111111111111111111111111",
			spendPub: "022222222222222222222222222222222222222222222222222222222222222222",
			dek: "secret-data-encryption-key",
			nested: {
				b_scan: "sensitive-b-scan",
				seed: "twelve secret words",
				safeField: "public-value",
			},
		};

		const sanitized = sanitize(sensitiveData);

		expect(sanitized.scanPriv).toBe("[REDACTED]");
		expect(sanitized.dek).toBe("[REDACTED]");
		expect(sanitized.nested.b_scan).toBe("[REDACTED]");
		expect(sanitized.nested.seed).toBe("[REDACTED]");
		expect(sanitized.nested.safeField).toBe("public-value");
		expect(sanitized.spendPub).toBe(
			"022222222222222222222222222222222222222222222222222222222222222222",
		);
	});

	it("redacts sensitive auth headers like X-SP-Sig and authorization", () => {
		const headers = {
			"X-SP-Timestamp": "1791201600",
			"X-SP-Nonce": "abcdef1234567890",
			"X-SP-Sig": "e5812398471209384102938401923840192834019283401928340192384",
			Authorization: "Bearer secret-token",
		};

		const sanitized = sanitize(headers);

		expect(sanitized["X-SP-Timestamp"]).toBe("1791201600");
		expect(sanitized["X-SP-Nonce"]).toBe("abcdef1234567890");
		expect(sanitized["X-SP-Sig"]).toBe("[REDACTED]");
		expect(sanitized.Authorization).toBe("[REDACTED]");
	});

	it("logger does not throw and formats messages cleanly", () => {
		const logger = new SanitizedLogger("debug", true); // silent for test output
		expect(() => {
			logger.info("Registering account", {
				accountId: "abc12345",
				scanPriv: "0101010101010101010101010101010101010101010101010101010101010101",
			});
			logger.warn("Warning test");
			logger.error("Error test");
		}).not.toThrow();
	});
});
