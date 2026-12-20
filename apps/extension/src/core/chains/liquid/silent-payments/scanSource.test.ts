import { describe, expect, it } from "bun:test";

import type { SilentPaymentsScanSettings } from "../chains/LiquidChainRecord";
import {
	consentedScanNodeUrl,
	normalizeScanNodeUrl,
	normalizeTweakServerUrl,
	resolveScanSource,
} from "./scanSource";

const resolve = (silentPaymentsScan?: SilentPaymentsScanSettings) =>
	resolveScanSource({ silentPaymentsScan });

describe("resolveScanSource", () => {
	it("scans from the wallet unless the user chose otherwise", () => {
		expect(resolve()).toEqual({ mode: "wallet" });
		// Servers entered earlier stay in the settings without being used.
		expect(
			resolve({
				consentedScanNodeUrl: "https://node.example",
				mode: "wallet",
				scanNodeUrl: "https://node.example",
				tweakServerUrl: "https://tweaks.example",
			}),
		).toEqual({ mode: "wallet" });
	});

	it("uses the chosen tweak server, with its path", () => {
		expect(
			resolve({ mode: "tweak-server", tweakServerUrl: " https://sp.example/testnet/tweaks/ " }),
		).toEqual({ api: "https://sp.example/testnet/tweaks/v1", mode: "tweak-server" });
	});

	it("falls back to the wallet when the chosen server is unusable", () => {
		expect(resolve({ mode: "tweak-server" })).toEqual({ mode: "wallet" });
		expect(resolve({ mode: "tweak-server", tweakServerUrl: "javascript:alert(1)" })).toEqual({
			mode: "wallet",
		});
		expect(resolve({ mode: "scan-node" })).toEqual({ mode: "wallet" });
	});

	it("uses a scan node only with consent to that very node", () => {
		const scan = { mode: "scan-node", scanNodeUrl: "https://node.example/scan" } as const;
		expect(resolve(scan)).toEqual({ mode: "wallet" });
		expect(resolve({ ...scan, consentedScanNodeUrl: "https://node.example" })).toEqual({
			mode: "wallet",
		});
		expect(resolve({ ...scan, consentedScanNodeUrl: "https://node.example/scan/" })).toEqual({
			mode: "scan-node",
			nodeUrl: "https://node.example/scan",
		});
	});
});

describe("server URLs", () => {
	it("takes a scan node over HTTPS, or over HTTP on this computer only", () => {
		expect(normalizeScanNodeUrl("https://node.example/")).toBe("https://node.example");
		expect(normalizeScanNodeUrl("http://localhost:13353")).toBe("http://localhost:13353");
		expect(normalizeScanNodeUrl("http://127.0.0.1:13353")).toBe("http://127.0.0.1:13353");
		expect(normalizeScanNodeUrl("http://node.example")).toBeUndefined();
		expect(normalizeScanNodeUrl("http://localhost.evil.example")).toBeUndefined();
		expect(normalizeScanNodeUrl("http://127.0.0.1.evil.example")).toBeUndefined();
		expect(normalizeScanNodeUrl("ftp://localhost")).toBeUndefined();
	});

	it("refuses a URL with credentials, a query or a fragment", () => {
		expect(normalizeTweakServerUrl("https://user:pw@sp.example")).toBeUndefined();
		expect(normalizeTweakServerUrl("https://sp.example/?a=1")).toBeUndefined();
		expect(normalizeTweakServerUrl("https://sp.example/#x")).toBeUndefined();
		expect(normalizeTweakServerUrl("")).toBeUndefined();
	});

	it("names the node that holds the scan key in any mode, so it can be deleted there", () => {
		expect(
			consentedScanNodeUrl({
				silentPaymentsScan: {
					consentedScanNodeUrl: "https://node.example",
					mode: "wallet",
					scanNodeUrl: "https://node.example",
				},
			}),
		).toBe("https://node.example");
	});
});
