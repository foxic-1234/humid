import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

import { lwk } from "./adapters/lwk/lwkWasmForTests";
import { createLiquidChainRecord } from "./chains/createBuiltInLiquidChains";
import type { LiquidScanTarget } from "./contract";
import { LIQUID_TESTNET_CHAIN_ID } from "./domain/LiquidChain";
import {
	getSilentPaymentBirthday,
	getTrackedSilentPaymentUtxos,
	resetLocalScannerForTesting,
	saveSilentPaymentBirthday,
	setSpStoreVaultForTesting,
} from "./silent-payments";
import { resetExplorerLimiterForTesting } from "./silent-payments/explorer";
import {
	buildPaymentTx,
	createTestRecipientKeys,
	fakeExplorer,
} from "./silent-payments/localScannerTestChain";
import { useMemorySpStore } from "./silent-payments/storeTestStorage";

mock.module("webextension-polyfill", () => ({
	default: { runtime: { id: "test-runtime" } },
}));
mock.module("./adapters/lwk/loadLwkWasm", () => ({ loadLwkWasm: async () => lwk }));
mock.module("./adapters/lwk/sync-worker/createSyncWorkerClient", () => ({
	getSyncWorkerClient: () => ({
		readActivity: async () => ({ items: [] }),
		scanAndRead: async () => {
			throw new Error("LWK scan failed");
		},
	}),
}));

const { createLiquidChainGroup } = await import("./createLiquidChainGroup");

describe("scanPortfolio when LWK's scan fails", () => {
	const keys = createTestRecipientKeys();
	const address = "tlqsp1localwalletaddress";
	const chain = createLiquidChainRecord({ id: LIQUID_TESTNET_CHAIN_ID, name: "Liquid Testnet" });
	const { accountRuntime } = createLiquidChainGroup();
	const realFetch = globalThis.fetch;

	const target = (restoredWallet: boolean): LiquidScanTarget => ({
		chain,
		descriptor: "ct(slip77(00),elwpkh(00))",
		restoredWallet,
		silentPaymentAddress: address,
		silentPaymentKeys: keys,
	});

	beforeEach(() => {
		useMemorySpStore();
		resetLocalScannerForTesting();
		resetExplorerLimiterForTesting({ requestsPerSecond: Infinity });
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	afterAll(() => {
		setSpStoreVaultForTesting(null);
	});

	it("still scans for Silent Payments, then fails with LWK's error", async () => {
		const { blockTx, validTx } = buildPaymentTx(keys, 0x31);
		globalThis.fetch = fakeExplorer(100, { 100: [blockTx] }, () => undefined);

		await expect(accountRuntime.scanPortfolio(target(false))).rejects.toThrow("LWK scan failed");

		expect((await getTrackedSilentPaymentUtxos()).map((u) => u.txid)).toEqual([validTx.txid]);
	});

	it("goes on with a restored wallet's scan that has chosen its start", async () => {
		const { blockTx, validTx } = buildPaymentTx(keys, 0x32);
		globalThis.fetch = fakeExplorer(100, { 100: [blockTx] }, () => undefined);
		await saveSilentPaymentBirthday(chain.id, address, 95);

		await expect(accountRuntime.scanPortfolio(target(true))).rejects.toThrow("LWK scan failed");

		expect((await getTrackedSilentPaymentUtxos()).map((u) => u.txid)).toEqual([validTx.txid]);
	});

	it("does not choose a restored wallet's start without LWK's history", async () => {
		const requests: string[] = [];
		globalThis.fetch = fakeExplorer(100, {}, () => undefined, requests);

		await expect(accountRuntime.scanPortfolio(target(true))).rejects.toThrow("LWK scan failed");

		expect(requests).toEqual([]);
		expect(await getSilentPaymentBirthday(chain.id, address)).toBeNull();
	});
});
