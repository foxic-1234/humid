import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";

import {
	computeAccountId,
	computeInputsHash,
	computeLabelTweak,
	computeOutputTweak,
	deriveLabeledSilentPaymentAddress,
	findSmallestOutpoint,
	MissingPrevoutError,
	parseRawElementsTransaction,
	toScalarBigInt,
} from "@humid/sp-core";
import { encodeRawElementsTransaction } from "@humid/sp-core/testing";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { numberToBytesBE } from "@noble/curves/utils.js";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { loadLwkWasm } from "../adapters/lwk/loadLwkWasm";
import { lwk } from "../adapters/lwk/lwkWasmForTests";
import { createLiquidChainRecord } from "../chains/createBuiltInLiquidChains";
import type { LiquidChainRecord } from "../chains/LiquidChainRecord";
import { LIQUID_MAINNET_CHAIN_ID, LIQUID_TESTNET_CHAIN_ID } from "../domain/LiquidChain";
import {
	deleteFromScanNode,
	followScanNode,
	getSilentPaymentLabels,
	getSilentPaymentLocalScanProgress,
	getSilentPaymentNodeCursor,
	getSilentPaymentScanTimings,
	getTrackedSilentPaymentUtxos,
	registerScanNodeAccount,
	rescanFromScanNode,
	resetExplorerLimiterForTesting,
	resetScanNodeSyncForTesting,
	resolveScanNodeAccount,
	resolveScanNodeNetwork,
	retargetScanNodeFollow,
	saveSilentPaymentBirthday,
	saveSilentPaymentNodeCursor,
	saveTrackedSilentPaymentUtxo,
	type ScanNodeEvent,
	ScanNodeHttpError,
	setSpStoreVaultForTesting,
	SP_STORAGE_KEY,
	syncFromScanNode,
	type TrackedSilentPaymentUtxo,
	updateSilentPaymentLabels,
} from "./index";
import { useMemorySpStore } from "./storeTestStorage";
import type { SilentPaymentRecipientKeys } from "./types";
import {
	isTransientVerificationError,
	TransientVerificationError,
	verifyAndUnblindEvent,
} from "./verifyNodeEvent";

mock.module("../adapters/lwk/loadLwkWasm", () => ({ loadLwkWasm: async () => lwk }));

const NODE_URL = "http://localhost:3999";

const PAYMENT_SATS = 5_000_000n;
// The payment output's explicit value: 0x01 prefix and 8-byte big-endian amount.
const PAYMENT_VALUE_HEX = "01" + PAYMENT_SATS.toString(16).padStart(16, "0");

function keyPair(last: number) {
	const privateKey = new Uint8Array(32);
	privateKey[31] = last;
	return { privateKey, publicKey: secp256k1.getPublicKey(privateKey, true) };
}

function createTestRecipientKeys(): SilentPaymentRecipientKeys {
	return { scanKey: keyPair(0x11), spendKey: keyPair(0x22) };
}

/**
 * A P2WPKH-funded payment of PAYMENT_SATS to `keys` at k = 0 (to label `labelTweak`, if given),
 * with its coinbase parent.
 */
function buildPaymentTx(keys: SilentPaymentRecipientKeys, nonce: number, labelTweak?: bigint) {
	const inPrivKey = new Uint8Array(32);
	inPrivKey[31] = nonce;
	const inPubKey = secp256k1.getPublicKey(inPrivKey, true);

	const parentTx = encodeRawElementsTransaction({
		vin: [{ isCoinbase: true, txid: "00".repeat(32), vout: 0 }],
		vout: [
			{ scriptPubKeyHex: "0014" + bytesToHex(ripemd160(sha256(inPubKey))), valueSats: 10_000_000n },
		],
	});

	const inputHash = computeInputsHash(
		findSmallestOutpoint([{ txid: parentTx.txid, vout: 0 }]),
		inPubKey,
	);
	const S = secp256k1.Point.fromHex(inPubKey)
		.multiply(toScalarBigInt(inputHash))
		.multiply(toScalarBigInt(keys.scanKey.privateKey))
		.toRawBytes(true);
	let spendPoint = secp256k1.Point.fromHex(keys.spendKey.publicKey);
	if (labelTweak !== undefined)
		spendPoint = spendPoint.add(secp256k1.Point.BASE.multiply(labelTweak));
	const P0 = spendPoint.add(secp256k1.Point.BASE.multiply(computeOutputTweak(S, 0)));

	const validTx = encodeRawElementsTransaction({
		vin: [{ txid: parentTx.txid, vout: 0, witness: ["", bytesToHex(inPubKey)] }],
		vout: [
			{
				scriptPubKeyHex: "5120" + bytesToHex(P0.toRawBytes(true).slice(1)),
				valueSats: PAYMENT_SATS,
			},
		],
	});

	return { parentTx, parentTxHex: parentTx.rawHex, validTx };
}

/** `rawHex` with the payment's explicit value replaced by a commitment LWK cannot open. */
function withCommittedValue(rawHex: string) {
	const committed = rawHex.replace(PAYMENT_VALUE_HEX, "08" + "44".repeat(32));
	expect(committed).not.toBe(rawHex);
	return { rawHex: committed, txid: parseRawElementsTransaction(committed).txid! };
}

type PublishedTx = {
	hex: string;
	status?: { block_height?: number; block_time?: number; confirmed: boolean };
};

/**
 * Esplora's answer to `/tx/{txid}/hex` and `/tx/{txid}/status` for the transactions a test
 * publishes, or null for any other URL. An unpublished txid gets real Esplora's answers: 404 for
 * `/hex`, and `{"confirmed":false}` with HTTP 200 for `/status`.
 */
function explorerTxResponse(u: URL, published: Record<string, PublishedTx>): Response | null {
	if (/\/tx\/[0-9a-f]{64}\/outspend\/\d+$/.test(u.pathname)) {
		return new Response(JSON.stringify({ spent: false }), { status: 200 });
	}
	const m = /\/tx\/([0-9a-f]{64})\/(hex|status)$/.exec(u.pathname);
	if (!m) return null;
	const tx = published[m[1]];
	if (m[2] === "hex") {
		return tx
			? new Response(tx.hex, { status: 200 })
			: new Response("Transaction not found", { status: 404 });
	}
	return new Response(JSON.stringify(tx?.status ?? { confirmed: false }), { status: 200 });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const LIVE_STATUS = {
	accountId: "acc",
	backfillHeight: 300,
	birthdayHeight: 100,
	liveHeight: 300,
	state: "live",
	tipHeight: 300,
};

type Call = { body?: string; headers: Record<string, string>; method: string; url: URL };

/**
 * Replace `fetch` with the scan node (localhost, live at tip 300, serving `events` after the
 * cursor) and the explorer (knowing `published`). `route` may answer any request first.
 * Returns the log of requests.
 */
/** The explorer's chain and mempool, as the block-level requests read them. */
type ChainView = {
	blocks?: Record<number, { hash: string; time: number; txids: string[] }>;
	mempool?: string[];
};

/** Esplora's answer to the requests that name a block or nothing, or null for any other URL. */
function explorerChainResponse(u: URL, view: ChainView): Response | null {
	if (u.pathname.endsWith("/mempool/txids")) return json(view.mempool ?? []);
	const height = /\/block-height\/(\d+)$/.exec(u.pathname);
	if (height) {
		const block = view.blocks?.[Number(height[1])];
		return block ? new Response(block.hash) : new Response("Block not found", { status: 404 });
	}
	const blockPath = /\/block\/([0-9a-f]{64})(\/txids)?$/.exec(u.pathname);
	if (blockPath) {
		const block = Object.values(view.blocks ?? {}).find((b) => b.hash === blockPath[1]);
		if (!block) return new Response("Block not found", { status: 404 });
		return blockPath[2] ? json(block.txids) : json({ id: block.hash, timestamp: block.time });
	}
	return null;
}

function mockNetwork({
	chainView = {},
	eventTxs,
	events = [],
	published = {},
	route,
}: {
	chainView?: ChainView;
	/** The node says it sends every event's transaction it has. */
	eventTxs?: boolean;
	events?: ScanNodeEvent[];
	published?: Record<string, PublishedTx>;
	route?: (call: Call) => Response | null;
} = {}): Call[] {
	const calls: Call[] = [];
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const call: Call = {
			body: init?.body as string | undefined,
			headers: (init?.headers ?? {}) as Record<string, string>,
			method: init?.method ?? "GET",
			url: new URL(input),
		};
		calls.push(call);
		const routed = route?.(call);
		if (routed) return routed;

		const { url } = call;
		if (url.hostname !== "localhost") {
			return (
				explorerChainResponse(url, chainView) ??
				explorerTxResponse(url, published) ??
				new Response("Not found", { status: 404 })
			);
		}
		if (url.pathname === "/v1/info") {
			return json({
				network: "liquid-testnet",
				startHeight: 10,
				syncState: "synced",
				tipHeight: 300,
				version: "1.0.0",
			});
		}
		if (url.pathname.endsWith("/events")) {
			const since = Number(url.searchParams.get("since"));
			const pending = events.filter((e) => e.seq > since);
			return json({
				events: pending,
				hasMore: false,
				nextSeq: pending.at(-1)?.seq ?? since,
				...(eventTxs ? { eventTxs } : {}),
			});
		}
		return json(LIVE_STATUS);
	}) as unknown as typeof fetch;
	return calls;
}

/** The tracked SP UTXO at `txid`, if any. */
const tracked = (txid: string) =>
	getTrackedSilentPaymentUtxos().then((all) => all.find((u) => u.txid === txid));

/** A `found` event at `txid:0`. */
const found = (seq: number, txid: string, prevTxHexes: string[]): ScanNodeEvent => ({
	prevTxHexes,
	seq,
	txid,
	type: "found",
	vout: 0,
});

/** A `confirmed` event at `txid:0`, height 251, seq 202. */
const confirmed = (txid: string, parentTxHex: string): ScanNodeEvent => ({
	blockHeight: 251,
	prevTxHexes: [parentTxHex],
	seq: 202,
	txid,
	type: "confirmed",
	vout: 0,
});

const isAccountStatus = (call: Call) =>
	call.url.hostname === "localhost" && call.url.pathname.endsWith("/status");

describe("scan node client and event sync", () => {
	const keys = createTestRecipientKeys();
	const address = "tlqsp1mockaddress";
	const base = createLiquidChainRecord({ id: LIQUID_TESTNET_CHAIN_ID, name: "Liquid Testnet" });
	const chain: LiquidChainRecord = {
		...base,
		settings: {
			...base.settings,
			silentPaymentsScan: {
				consentedScanNodeUrl: NODE_URL,
				mode: "scan-node",
				scanNodeUrl: NODE_URL,
			},
		},
	};
	const account = { chain, recipientKeys: keys, silentPaymentAddress: address };
	const verification = { ...account, explorerApi: "https://explorer.test/api" };
	const sync = () => syncFromScanNode(account);
	const cursor = () => getSilentPaymentNodeCursor(chain.id, address, NODE_URL);

	const setCursor = (seq: number) =>
		saveSilentPaymentNodeCursor(chain.id, address, { nodeUrl: NODE_URL, seq });

	/** A tracked, confirmed and unspent SP UTXO of this account at `txid:0`. */
	const saveUtxo = (txid: string, overrides: Partial<TrackedSilentPaymentUtxo> = {}) =>
		saveTrackedSilentPaymentUtxo({
			address: "tex1ptarget",
			amountSats: "100000",
			blockTime: 1234567,
			chainId: chain.id,
			confirmed: true,
			createdAt: Date.now(),
			outputIndex: 0,
			rawAssetId: "asset",
			recipientAddress: address,
			scriptPubKeyHex: "5120" + "33".repeat(32),
			spent: false,
			txid,
			...overrides,
		});

	const realFetch = globalThis.fetch;

	// Load LWK before any test replaces `fetch`, which the wasm loader goes through.
	beforeAll(async () => {
		await loadLwkWasm();
	});

	beforeEach(async () => {
		useMemorySpStore();
		resetExplorerLimiterForTesting();
		resetScanNodeSyncForTesting();
		await saveSilentPaymentBirthday(chain.id, address, 100);
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	afterAll(() => {
		setSpStoreVaultForTesting(null);
	});

	describe("account requests", () => {
		it("resolves the protocol network from the chain record", () => {
			expect(
				resolveScanNodeNetwork(
					createLiquidChainRecord({ id: LIQUID_MAINNET_CHAIN_ID, name: "Liquid" }),
				),
			).toBe("liquid-mainnet");
			expect(resolveScanNodeNetwork(chain)).toBe("liquid-testnet");
		});

		it("registers with a signed PUT carrying birthday, network and the change label", async () => {
			const calls = mockNetwork();

			const res = await registerScanNodeAccount(resolveScanNodeAccount(chain, keys), 1000);

			const put = calls.find((c) => c.method === "PUT")!;
			expect(put.url.pathname).toBe(
				`/v1/accounts/${computeAccountId("liquid-testnet", keys.scanKey.publicKey)}`,
			);
			expect(put.headers["X-SP-Sig"]).toHaveLength(128);
			expect(JSON.parse(put.body!)).toMatchObject({
				birthdayHeight: 1000,
				labelIndices: [0],
				network: "liquid-testnet",
			});
			expect(res.state).toBe("live");
		});

		it("rescans with a signed PATCH and resets the local cursor", async () => {
			await setCursor(42);
			const calls = mockNetwork({
				route: ({ method }) =>
					method === "PATCH"
						? json({ ...LIVE_STATUS, birthdayHeight: 123456, state: "backfilling" })
						: null,
			});

			await rescanFromScanNode({ ...account, birthdayHeight: 123456 });

			const patch = calls.find((c) => c.method === "PATCH")!;
			expect(patch.headers["X-SP-Sig"]).toBeDefined();
			expect(JSON.parse(patch.body!)).toEqual({ birthdayHeight: 123456 });
			expect(await cursor()).toBe(0);
		});

		it("fails a rescan or a registration the node refuses with INVALID_BIRTHDAY", async () => {
			const invalidBirthday = json(
				{ error: { code: "INVALID_BIRTHDAY", details: null, message: "below indexed range" } },
				400,
			);
			mockNetwork({ route: () => invalidBirthday.clone() });
			await expect(rescanFromScanNode({ ...account, birthdayHeight: 1000 })).rejects.toThrow(
				"below indexed range",
			);

			mockNetwork({
				route: (call) =>
					isAccountStatus(call)
						? json({ error: { code: "ACCOUNT_NOT_FOUND" } }, 404)
						: call.method === "PUT"
							? invalidBirthday.clone()
							: null,
			});
			await expect(sync()).rejects.toThrow("below indexed range");
		});

		it("deletes the account with a signed DELETE and clears the cursor", async () => {
			await setCursor(42);
			const calls = mockNetwork({
				route: ({ method }) =>
					method === "DELETE" ? json({ accountId: "acc", deleted: true }) : null,
			});

			await deleteFromScanNode(account);

			const del = calls.find((c) => c.method === "DELETE")!;
			expect(del.url.pathname).toBe(
				`/v1/accounts/${computeAccountId("liquid-testnet", keys.scanKey.publicKey)}`,
			);
			expect(del.headers["X-SP-Sig"]).toBeDefined();
			expect(await cursor()).toBe(0);
		});

		it("sync of a known account reads status and events without registering", async () => {
			const calls = mockNetwork();

			await sync();

			expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
			expect(calls.some(isAccountStatus)).toBe(true);
			expect(calls.some((c) => c.url.pathname.endsWith("/events"))).toBe(true);
		});

		it("registers on a 404 status, with this account's own birthday", async () => {
			await saveSilentPaymentBirthday(chain.id, address, 150);
			await saveSilentPaymentBirthday(chain.id, "tlqsp1otheraccount", 120);
			let statusQueries = 0;
			const calls = mockNetwork({
				route: (call) => {
					if (isAccountStatus(call) && ++statusQueries === 1) {
						return json({ error: { code: "ACCOUNT_NOT_FOUND" } }, 404);
					}
					return call.method === "PUT" ? json({ ...LIVE_STATUS, state: "backfilling" }, 201) : null;
				},
			});

			await sync();

			const puts = calls.filter((c) => c.method === "PUT");
			expect(puts).toHaveLength(1);
			expect(JSON.parse(puts[0]!.body!).birthdayHeight).toBe(150);
			expect(statusQueries).toBe(2);
		});

		it("registers on a 404 status with the change label and every user label", async () => {
			await updateSilentPaymentLabels(chain.id, address, () => [
				{ address: "tlqsp1five", createdAt: 1, index: 5, name: "Shop" },
				{ address: "tlqsp1two", createdAt: 1, index: 2, name: "Tips" },
			]);
			let statusQueries = 0;
			const calls = mockNetwork({
				route: (call) => {
					if (isAccountStatus(call) && ++statusQueries === 1) {
						return json({ error: { code: "ACCOUNT_NOT_FOUND" } }, 404);
					}
					return call.method === "PUT" ? json(LIVE_STATUS, 201) : null;
				},
			});

			await sync();

			const put = calls.find((c) => c.method === "PUT")!;
			expect(JSON.parse(put.body!).labelIndices).toEqual([0, 2, 5]);
		});

		it("keeps labels the node scans for that the wallet does not know, as after a restore", async () => {
			mockNetwork({
				route: (call) =>
					isAccountStatus(call) ? json({ ...LIVE_STATUS, labelIndices: [0, 4] }) : null,
			});

			await sync();

			const labels = await getSilentPaymentLabels(chain.id, address);
			expect(labels.map((l) => [l.index, l.name])).toEqual([[4, "Label 4"]]);
			expect(labels[0]!.address).toBe(
				deriveLabeledSilentPaymentAddress(keys, 4, "testnet").address,
			);
		});

		it("throws ScanNodeHttpError on a non-404 error", async () => {
			mockNetwork({
				route: (call) =>
					isAccountStatus(call) ? json({ error: { code: "UNAUTHORIZED" } }, 401) : null,
			});

			const err = await sync().catch((e: unknown) => e);

			expect(err).toBeInstanceOf(ScanNodeHttpError);
			expect((err as ScanNodeHttpError).status).toBe(401);
		});
	});

	it("isTransientVerificationError classifies by type only, never by message", () => {
		expect(isTransientVerificationError(new MissingPrevoutError("missing prevout"))).toBe(true);
		expect(isTransientVerificationError(new TransientVerificationError("transient"))).toBe(true);
		expect(isTransientVerificationError({ message: "aborted", name: "AbortError" })).toBe(true);
		expect(isTransientVerificationError({ message: "timeout", name: "TimeoutError" })).toBe(true);

		expect(isTransientVerificationError(new Error("operation aborted: bad input"))).toBe(false);
		expect(isTransientVerificationError(new Error("timeout parsing witness"))).toBe(false);
		expect(isTransientVerificationError(new Error("fetch failed"))).toBe(false);
		// A TypeError is as often a bug as a failed fetch; a bug must not halt sync forever.
		expect(isTransientVerificationError(new TypeError("fetch failed"))).toBe(false);
		expect(isTransientVerificationError(new SyntaxError("Unexpected token"))).toBe(false);
		expect(isTransientVerificationError(null)).toBe(false);
		expect(isTransientVerificationError(undefined)).toBe(false);
	});

	describe("found and confirmed events", () => {
		it("rejects a payment the node built itself (valid P_k, unknown to the explorer)", async () => {
			// With b_scan the node computes S without any input key, so P_k checks out.
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x71);
			mockNetwork({ events: [{ ...found(1, validTx.txid, [parentTxHex]), type: "confirmed" }] });

			await sync();

			expect(await getTrackedSilentPaymentUtxos()).toEqual([]);
			// A permanent rejection: the cursor moves past it.
			expect(await cursor()).toBe(1);
		});

		it("does not credit a real payment under a txid the node names falsely", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x72);
			// A real transaction that does not pay this wallet.
			const otherTx = encodeRawElementsTransaction({
				vin: [{ txid: "77".repeat(32), vout: 0, witness: ["", "02" + "79".repeat(32)] }],
				vout: [{ scriptPubKeyHex: "5120" + "ee".repeat(32), valueSats: 1000n }],
			});
			mockNetwork({
				events: [found(1, otherTx.txid, [parentTxHex])],
				published: {
					[otherTx.txid]: { hex: otherTx.rawHex },
					[validTx.txid]: { hex: validTx.rawHex },
				},
			});

			await sync();
			expect(await getTrackedSilentPaymentUtxos()).toEqual([]);
		});

		it("takes confirmation and blockTime from the explorer, not from the node's event", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x61);
			mockNetwork({
				// The node's claims are ignored.
				events: [
					{
						...found(1, validTx.txid, [parentTxHex]),
						blockHeight: 123,
						blockTime: 1111111111,
						type: "confirmed",
					},
				],
				published: {
					[validTx.txid]: {
						hex: validTx.rawHex,
						status: { block_height: 123, block_time: 1680000000, confirmed: true },
					},
				},
			});

			await sync();

			expect(await tracked(validTx.txid)).toMatchObject({
				blockHeight: 123,
				blockTime: 1680000000,
			});
		});

		it("keeps a mempool payment unconfirmed when the node claims it is mined", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x73);
			mockNetwork({
				events: [
					{
						...found(1, validTx.txid, [parentTxHex]),
						blockHeight: 299,
						blockTime: 1700000000,
						type: "confirmed",
					},
				],
				published: { [validTx.txid]: { hex: validTx.rawHex, status: { confirmed: false } } },
			});

			await sync();

			expect(await tracked(validTx.txid)).toMatchObject({ blockTime: null, confirmed: false });
		});

		it("resolves prevouts on the explorer when the node sends no parents", async () => {
			const { parentTx, validTx } = buildPaymentTx(keys, 0x55);
			const parentOut = parseRawElementsTransaction(parentTx.rawHex).vout[0]!;
			mockNetwork({
				events: [found(10, validTx.txid, [])],
				published: { [validTx.txid]: { hex: validTx.rawHex } },
				route: ({ url }) =>
					url.pathname.endsWith(`/tx/${parentTx.txid}`)
						? json({ vout: [{ scriptpubkey: parentOut.scriptPubKey }] })
						: null,
			});

			await sync();

			expect((await tracked(validTx.txid))?.amountSats).toBe(PAYMENT_SATS.toString());
			expect(await cursor()).toBe(10);
		});

		const transientFailures: Array<[string, (call: Call, parentTxid: string) => Response | null]> =
			[
				[
					"the explorer answers 503 for the transaction",
					({ url }) =>
						url.pathname.endsWith("/hex") ? new Response("busy", { status: 503 }) : null,
				],
				[
					"the explorer answers 503 for a prevout",
					({ url }, parentTxid) =>
						url.pathname.endsWith(`/tx/${parentTxid}`)
							? new Response("busy", { status: 503 })
							: null,
				],
				[
					"the explorer is unreachable for a prevout",
					({ url }, parentTxid) => {
						if (url.pathname.endsWith(`/tx/${parentTxid}`)) throw new TypeError("fetch failed");
						return null;
					},
				],
			];
		for (const [situation, failure] of transientFailures) {
			it(`keeps the cursor and halts when ${situation}`, async () => {
				const { parentTx, validTx } = buildPaymentTx(keys, 0x74);
				await setCursor(5);
				mockNetwork({
					events: [found(6, validTx.txid, [])],
					published: { [validTx.txid]: { hex: validTx.rawHex } },
					route: (call) => failure(call, parentTx.txid),
				});

				expect(await sync()).toBe("waiting");

				expect(await getTrackedSilentPaymentUtxos()).toEqual([]);
				expect(await cursor()).toBe(5);
			});
		}

		it("discards a forged event (P_k mismatch), moves past it and credits the next one", async () => {
			const { parentTx, parentTxHex, validTx } = buildPaymentTx(keys, 0x56);
			const forgedTx = encodeRawElementsTransaction({
				vin: [
					{
						txid: parentTx.txid,
						vout: 0,
						witness: ["", bytesToHex(secp256k1.getPublicKey(numberToBytesBE(0x56n, 32), true))],
					},
				],
				// Paying someone else, not this recipient
				vout: [{ scriptPubKeyHex: "5120" + "ee".repeat(32), valueSats: 1_000_000n }],
			});
			await setCursor(20);
			mockNetwork({
				events: [found(21, forgedTx.txid, [parentTxHex]), found(22, validTx.txid, [parentTxHex])],
				published: {
					[forgedTx.txid]: { hex: forgedTx.rawHex },
					[validTx.txid]: { hex: validTx.rawHex },
				},
			});

			await sync();

			expect((await getTrackedSilentPaymentUtxos()).map((u) => u.txid)).toEqual([validTx.txid]);
			expect(await cursor()).toBe(22);
		});

		it("discards an event whose transaction the explorer returns unparsable", async () => {
			const txid = "99".repeat(32);
			await setCursor(50);
			mockNetwork({ events: [found(51, txid, [])], published: { [txid]: { hex: "deadbeef" } } });

			await sync();
			expect(await cursor()).toBe(51);
		});

		it("a failed write of a verified payment fails the sync and keeps the cursor", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x75);
			const memory = new Map<string, string>();
			setSpStoreVaultForTesting({
				deleteItem: async (key) => {
					memory.delete(key);
				},
				getItem: async (key) => memory.get(key) ?? null,
				setItem: async (key, value) => {
					if (key === SP_STORAGE_KEY) throw new Error("quota exceeded");
					memory.set(key, value);
				},
				updateItem: async () => {
					throw new Error("unused");
				},
			});
			await saveSilentPaymentBirthday(chain.id, address, 100);
			await setCursor(2);
			mockNetwork({
				events: [found(3, validTx.txid, [parentTxHex])],
				published: { [validTx.txid]: { hex: validTx.rawHex } },
			});

			await expect(sync()).rejects.toThrow("quota exceeded");
			expect(await cursor()).toBe(2);
		});
	});

	describe("events without their transaction from a node that sends them", () => {
		const namesATransaction = (calls: Call[]) =>
			calls.some((c) => c.url.hostname !== "localhost" && c.url.pathname.includes("/tx/"));

		it("discards a payment without asking the explorer about it", async () => {
			const txid = "ab".repeat(32);
			const calls = mockNetwork({
				eventTxs: true,
				events: [
					{
						blockHeight: 251,
						blockHash: "cd".repeat(32),
						seq: 7,
						txid,
						type: "confirmed",
						vout: 0,
					},
				],
			});

			await sync();

			expect(await tracked(txid)).toBeUndefined();
			expect(await cursor()).toBe(7);
			expect(namesATransaction(calls)).toBe(false);
		});

		it("discards a spend without asking the explorer about the output", async () => {
			const txid = "ac".repeat(32);
			await saveUtxo(txid);
			const calls = mockNetwork({
				eventTxs: true,
				events: [{ seq: 8, spentInTxid: "ad".repeat(32), txid, type: "spent", vout: 0 }],
			});

			await sync();

			expect((await tracked(txid))?.spent).toBeFalsy();
			expect(await cursor()).toBe(8);
			expect(namesATransaction(calls)).toBe(false);
		});
	});

	describe("spent and reorged events", () => {
		const outspend =
			(answer: Response) =>
			({ url }: Call) =>
				url.pathname.includes("/outspend/") ? answer : null;

		it("marks a UTXO spent when the explorer confirms the spend", async () => {
			const txid = "aa".repeat(32);
			await saveUtxo(txid);
			mockNetwork({
				events: [{ seq: 5, spentInTxid: "bb".repeat(32), txid, type: "spent", vout: 0 }],
				route: (call) =>
					call.url.pathname.endsWith(`/tx/${"bb".repeat(32)}`)
						? json({
								fee: 42,
								status: { block_height: 260, block_time: 1700000000, confirmed: true },
							})
						: outspend(json({ spent: true, txid: "bb".repeat(32) }))(call),
			});

			await sync();

			expect(await tracked(txid)).toMatchObject({
				spent: true,
				spentBlockHeight: 260,
				spentFeeSats: "42",
				spentInTxid: "bb".repeat(32),
			});
			expect(await cursor()).toBe(5);
		});

		it("ignores a spent event the explorer contradicts, and moves past it", async () => {
			const txid = "dd".repeat(32);
			await saveUtxo(txid);
			mockNetwork({
				events: [{ seq: 6, spentInTxid: "ee".repeat(32), txid, type: "spent", vout: 0 }],
				route: outspend(json({ spent: false })),
			});

			await sync();

			expect((await tracked(txid))?.spent).toBe(false);
			expect(await cursor()).toBe(6);
		});

		it("keeps the cursor and the UTXO unspent when the explorer gives no outspend answer", async () => {
			const txid = "a1".repeat(32);
			await saveUtxo(txid);
			await setCursor(4);
			mockNetwork({
				events: [{ seq: 5, txid, type: "spent", vout: 0 }],
				route: outspend(new Response("rate limited", { status: 429 })),
			});

			await sync();

			expect(await cursor()).toBe(4);
			expect((await tracked(txid))?.spent).toBe(false);
		});

		const B251 = "a5".repeat(32);
		const B260 = "a6".repeat(32);
		/** Requests that name a transaction rather than a block. */
		const namingTx = (calls: Call[]) =>
			calls.filter((c) => c.url.hostname !== "localhost" && /\/tx\//.test(c.url.pathname));

		it("rolls back the confirmation of a payment its block no longer lists", async () => {
			const txid = "cc".repeat(32);
			await saveUtxo(txid, { blockHeight: 251 });
			const calls = mockNetwork({
				chainView: { blocks: { 251: { hash: B251, time: 1, txids: ["01".repeat(32)] } } },
				events: [{ seq: 8, txid, type: "reorged", vout: 0 }],
			});

			await sync();

			expect(await tracked(txid)).toMatchObject({ blockTime: null, confirmed: false });
			expect(await cursor()).toBe(8);
			expect(namingTx(calls)).toEqual([]);
		});

		it("ignores a reorged event while the payment's block still lists it", async () => {
			const txid = "ff".repeat(32);
			await saveUtxo(txid, { blockHeight: 251 });
			mockNetwork({
				chainView: { blocks: { 251: { hash: B251, time: 1, txids: [txid] } } },
				events: [{ seq: 9, txid, type: "reorged", vout: 0 }],
			});

			await sync();

			expect(await tracked(txid)).toMatchObject({ blockTime: 1234567, confirmed: true });
			expect(await cursor()).toBe(9);
		});

		it("rolls back a payment recorded without its height only once it is back in the mempool", async () => {
			const kept = "f1".repeat(32);
			const back = "f2".repeat(32);
			await saveUtxo(kept);
			await saveUtxo(back);
			mockNetwork({
				chainView: { mempool: [back] },
				events: [
					{ seq: 1, txid: kept, type: "reorged", vout: 0 },
					{ seq: 2, txid: back, type: "reorged", vout: 0 },
				],
			});

			await sync();

			expect(await tracked(kept)).toMatchObject({ confirmed: true });
			expect(await tracked(back)).toMatchObject({ confirmed: false });
		});

		it("makes a spent UTXO unspent when its spend is in neither its block nor the mempool", async () => {
			const txid = "c3".repeat(32);
			await saveUtxo(txid, {
				blockHeight: 251,
				spent: true,
				spentBlockHeight: 260,
				spentInTxid: "d4".repeat(32),
			});
			mockNetwork({
				chainView: {
					blocks: {
						251: { hash: B251, time: 1, txids: [txid] },
						260: { hash: B260, time: 2, txids: [] },
					},
					mempool: [],
				},
				events: [{ seq: 10, spentInTxid: "d4".repeat(32), txid, type: "reorged", vout: 0 }],
			});

			await sync();

			expect(await tracked(txid)).toMatchObject({ confirmed: true, spent: false });
			expect(await cursor()).toBe(10);
		});

		it("keeps the spend of a UTXO whose funding tx is reorged out while the spend is in the mempool", async () => {
			const txid = "c5".repeat(32);
			await saveUtxo(txid, { blockHeight: 251, spent: true, spentInTxid: "d6".repeat(32) });
			mockNetwork({
				chainView: {
					blocks: { 251: { hash: B251, time: 1, txids: [] } },
					mempool: ["d6".repeat(32)],
				},
				events: [{ seq: 11, txid, type: "reorged", vout: 0 }],
			});

			await sync();

			expect(await tracked(txid)).toMatchObject({
				blockTime: null,
				confirmed: false,
				spent: true,
				spentInTxid: "d6".repeat(32),
			});
			expect(await cursor()).toBe(11);
		});

		it("keeps the cursor when the explorer gives no answer for a reorged event", async () => {
			const txid = "b4".repeat(32);
			await saveUtxo(txid, { blockHeight: 251 });
			await setCursor(7);
			mockNetwork({
				events: [{ seq: 8, txid, type: "reorged", vout: 0 }],
				route: ({ url }) =>
					url.pathname.includes("/block-height/") ? new Response("busy", { status: 503 }) : null,
			});

			await sync();

			expect(await cursor()).toBe(7);
			expect((await tracked(txid))?.confirmed).toBe(true);
		});

		it("moves past a reorged event for an output the wallet does not track", async () => {
			const calls = mockNetwork({
				events: [{ seq: 8, txid: "b2".repeat(32), type: "reorged", vout: 0 }],
			});

			await sync();

			expect(await cursor()).toBe(8);
			expect(calls.filter((c) => c.url.hostname !== "localhost")).toEqual([]);
		});

		it("forgets a mempool payment the explorer's mempool does not list either", async () => {
			const txid = "e1".repeat(32);
			await saveUtxo(txid, { blockTime: null, confirmed: false });
			const calls = mockNetwork({
				chainView: { mempool: ["e9".repeat(32)] },
				events: [{ seq: 12, txid, type: "dropped", vout: 0 }],
			});

			await sync();

			expect(await tracked(txid)).toBeUndefined();
			expect(await cursor()).toBe(12);
			expect(namingTx(calls)).toEqual([]);
		});

		it("ignores a dropped event while the explorer's mempool still lists the transaction", async () => {
			const txid = "e2".repeat(32);
			await saveUtxo(txid, { blockTime: null, confirmed: false });
			mockNetwork({
				chainView: { mempool: [txid] },
				events: [{ seq: 13, txid, type: "dropped", vout: 0 }],
			});

			await sync();

			expect(await tracked(txid)).toBeDefined();
			expect(await cursor()).toBe(13);
		});

		it("ignores a dropped event for a payment recorded as mined", async () => {
			const txid = "e4".repeat(32);
			await saveUtxo(txid);
			mockNetwork({
				chainView: { mempool: [] },
				events: [{ seq: 14, txid, type: "dropped", vout: 0 }],
			});

			await sync();

			expect(await tracked(txid)).toBeDefined();
			expect(await cursor()).toBe(14);
		});

		it("keeps the cursor and the UTXO when the explorer gives no answer for a dropped event", async () => {
			const txid = "e3".repeat(32);
			await saveUtxo(txid, { blockTime: null, confirmed: false });
			await setCursor(11);
			mockNetwork({
				events: [{ seq: 12, txid, type: "dropped", vout: 0 }],
				route: ({ url }) =>
					url.pathname.endsWith("/mempool/txids") ? new Response("busy", { status: 503 }) : null,
			});

			await sync();

			expect(await tracked(txid)).toBeDefined();
			expect(await cursor()).toBe(11);
		});
	});

	describe("events that carry their transaction", () => {
		const BLOCK_251 = "51".repeat(32);
		/** Requests that name a transaction rather than a block. */
		const namingTx = (calls: Call[]) =>
			calls.filter((c) => c.url.hostname !== "localhost" && /\/tx\//.test(c.url.pathname));

		it("discards a payment whose parent a node that sends transactions left out", async () => {
			const { validTx } = buildPaymentTx(keys, 0x8f);
			const calls = mockNetwork({
				chainView: { mempool: [validTx.txid] },
				eventTxs: true,
				events: [{ ...found(1, validTx.txid, []), txHex: validTx.rawHex }],
			});

			await sync();

			expect(await tracked(validTx.txid)).toBeUndefined();
			expect(await cursor()).toBe(1);
			expect(namingTx(calls)).toEqual([]);
		});

		it("credits a mempool payment the explorer's mempool lists, without asking for it", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x81);
			const calls = mockNetwork({
				chainView: { mempool: ["99".repeat(32), validTx.txid] },
				events: [{ ...found(1, validTx.txid, [parentTxHex]), txHex: validTx.rawHex }],
			});

			await sync();

			expect(await tracked(validTx.txid)).toMatchObject({
				amountSats: PAYMENT_SATS.toString(),
				confirmed: false,
			});
			expect(namingTx(calls)).toEqual([]);
		});

		it("credits a mined payment from its block's txids, with the block's time", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x82);
			const calls = mockNetwork({
				chainView: {
					blocks: { 251: { hash: BLOCK_251, time: 1_690_000_000, txids: [validTx.txid] } },
				},
				events: [
					{
						...confirmed(validTx.txid, parentTxHex),
						blockHash: BLOCK_251,
						blockTime: 5,
						txHex: validTx.rawHex,
					},
				],
			});

			await sync();

			expect(await tracked(validTx.txid)).toMatchObject({
				blockHeight: 251,
				blockTime: 1_690_000_000,
				confirmed: true,
			});
			expect(namingTx(calls)).toEqual([]);
			expect(await cursor()).toBe(202);
		});

		it("discards a transaction that is not the txid the event names", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x83);
			const other = buildPaymentTx(keys, 0x84).validTx;
			mockNetwork({
				chainView: { mempool: [validTx.txid, other.txid] },
				events: [{ ...found(1, validTx.txid, [parentTxHex]), txHex: other.rawHex }],
			});

			await sync();

			expect(await getTrackedSilentPaymentUtxos()).toEqual([]);
			expect(await cursor()).toBe(1);
		});

		it("discards a payment the explorer's mempool does not list (one the node built itself)", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x85);
			mockNetwork({
				chainView: { mempool: [] },
				events: [{ ...found(1, validTx.txid, [parentTxHex]), txHex: validTx.rawHex }],
			});

			await sync();

			expect(await getTrackedSilentPaymentUtxos()).toEqual([]);
			expect(await cursor()).toBe(1);
		});

		it("discards a payment in a block the explorer's chain does not have, once it must have it", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x86);
			const event = {
				...confirmed(validTx.txid, parentTxHex),
				blockHash: "ee".repeat(32),
				txHex: validTx.rawHex,
			};
			mockNetwork({
				chainView: { blocks: { 251: { hash: BLOCK_251, time: 1, txids: [validTx.txid] } } },
				events: [{ ...event, blockTime: Math.floor(Date.now() / 1000) - 3 * 60 * 60 }],
			});
			await sync();
			expect(await getTrackedSilentPaymentUtxos()).toEqual([]);
			expect(await cursor()).toBe(202);

			// A block mined moments ago may just be missing from the explorer: asked again later.
			await setCursor(0);
			resetScanNodeSyncForTesting();
			mockNetwork({
				chainView: { blocks: {} },
				events: [{ ...event, blockTime: Math.floor(Date.now() / 1000) }],
			});
			expect(await sync()).toBe("waiting");
			expect(await cursor()).toBe(0);
		});

		it("marks a UTXO spent from the spending transaction and its block, without naming either", async () => {
			const txid = "a1".repeat(32);
			await saveUtxo(txid);
			const spend = encodeRawElementsTransaction({
				vin: [{ txid, vout: 0, witness: ["55".repeat(64)] }],
				vout: [
					{ scriptPubKeyHex: "0014" + "66".repeat(20), valueSats: 800n },
					{ scriptPubKeyHex: "", valueSats: 37n },
				],
			});
			const calls = mockNetwork({
				chainView: {
					blocks: { 260: { hash: "60".repeat(32), time: 1_700_000_000, txids: [spend.txid] } },
				},
				events: [
					{
						blockHash: "60".repeat(32),
						blockHeight: 260,
						seq: 5,
						spentInTxHex: spend.rawHex,
						spentInTxid: spend.txid,
						txid,
						type: "spent",
						vout: 0,
					},
				],
			});

			await sync();

			expect(await tracked(txid)).toMatchObject({
				spent: true,
				spentBlockHeight: 260,
				spentBlockTime: 1_700_000_000,
				spentInTxid: spend.txid,
			});
			expect(namingTx(calls)).toEqual([]);
		});

		it("shows an unconfirmed spend at once, and lets it expire if no block confirms it", async () => {
			const txid = "a2".repeat(32);
			await saveUtxo(txid);
			const spend = encodeRawElementsTransaction({
				vin: [{ txid, vout: 0, witness: ["55".repeat(64)] }],
				vout: [{ scriptPubKeyHex: "0014" + "66".repeat(20), valueSats: 800n }],
			});
			mockNetwork({
				chainView: { mempool: [spend.txid] },
				events: [
					{
						seq: 6,
						spentInTxHex: spend.rawHex,
						spentInTxid: spend.txid,
						txid,
						type: "spent",
						vout: 0,
					},
				],
			});

			await sync();
			expect(await tracked(txid)).toMatchObject({ spent: true, spentInTxid: spend.txid });
			expect((await tracked(txid))?.spentBlockTime ?? null).toBeNull();

			// Two hours later the spend is still unmined: the output counts as unspent again.
			const realNow = Date.now;
			Date.now = () => realNow() + 2 * 60 * 60 * 1000 + 1000;
			try {
				mockNetwork({ chainView: { mempool: [] } });
				await sync();
			} finally {
				Date.now = realNow;
			}
			expect(await tracked(txid)).toMatchObject({ spent: false });
		});

		it("discards a spent event whose transaction does not spend the output", async () => {
			const txid = "a3".repeat(32);
			await saveUtxo(txid);
			const unrelated = encodeRawElementsTransaction({
				vin: [{ txid: "a4".repeat(32), vout: 0, witness: ["55".repeat(64)] }],
				vout: [{ scriptPubKeyHex: "0014" + "66".repeat(20), valueSats: 800n }],
			});
			mockNetwork({
				chainView: { mempool: [unrelated.txid] },
				events: [
					{
						seq: 7,
						spentInTxHex: unrelated.rawHex,
						spentInTxid: unrelated.txid,
						txid,
						type: "spent",
						vout: 0,
					},
				],
			});

			await sync();

			expect(await tracked(txid)).toMatchObject({ spent: false });
			expect(await cursor()).toBe(7);
		});
	});

	describe("outputs that fail to unblind", () => {
		it("verifyAndUnblindEvent returns the match with unblindFailed and amount 0", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 80);
			const committed = withCommittedValue(validTx.rawHex);
			mockNetwork({ published: { [committed.txid]: { hex: committed.rawHex } } });

			const verified = await verifyAndUnblindEvent({
				...verification,
				event: confirmed(committed.txid, parentTxHex),
			});

			expect(verified).toMatchObject({ amountSats: "0", rawAssetId: "", unblindFailed: true });
			expect(verified!.blindingKeyHex).toBeDefined();
		});

		it("verifyAndUnblindEvent matches change sent to label m = 0 without an explicit labelMap", async () => {
			const changeLabelTweak = computeLabelTweak(keys.scanKey.privateKey, 0);
			const { parentTxHex, validTx } = buildPaymentTx(keys, 82, changeLabelTweak);
			const committed = withCommittedValue(validTx.rawHex);
			mockNetwork({ published: { [committed.txid]: { hex: committed.rawHex } } });

			const verified = await verifyAndUnblindEvent({
				...verification,
				event: confirmed(committed.txid, parentTxHex),
			});

			expect(verified!.labelIndex).toBe(0);
			expect(verified!.labelTweakHex).toBe(bytesToHex(numberToBytesBE(changeLabelTweak, 32)));
		});

		it("verifyAndUnblindEvent matches a payment to a user label the node reports", async () => {
			const labelTweak = computeLabelTweak(keys.scanKey.privateKey, 3);
			const { parentTxHex, validTx } = buildPaymentTx(keys, 84, labelTweak);
			mockNetwork({ published: { [validTx.txid]: { hex: validTx.rawHex } } });

			const verified = await verifyAndUnblindEvent({
				...verification,
				event: { ...confirmed(validTx.txid, parentTxHex), labelIndex: 3 },
			});
			// Without the node naming the label, the output is not matched.
			const unlabeled = await verifyAndUnblindEvent({
				...verification,
				event: confirmed(validTx.txid, parentTxHex),
			});

			expect(verified).toMatchObject({ amountSats: PAYMENT_SATS.toString(), labelIndex: 3 });
			expect(verified!.labelTweakHex).toBe(bytesToHex(numberToBytesBE(labelTweak, 32)));
			expect(unlabeled).toBeNull();
		});

		it("sync stores the failed record and moves the cursor past it", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 81);
			const committed = withCommittedValue(validTx.rawHex);
			mockNetwork({
				events: [confirmed(committed.txid, parentTxHex)],
				published: {
					[committed.txid]: {
						hex: committed.rawHex,
						status: { block_height: 251, block_time: 1700000000, confirmed: true },
					},
				},
			});

			await sync();

			expect(await cursor()).toBe(202);
			expect(await tracked(committed.txid)).toMatchObject({ amountSats: "0", unblindFailed: true });
		});

		it("does not retry a failed unblind on sync; a rescan's replayed event re-verifies it", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 83);
			// A record the node reported before, which failed to unblind at the time.
			await saveUtxo(validTx.txid, {
				amountSats: "0",
				blindingKeyHex: "cc".repeat(32),
				rawAssetId: "",
				tweakHex: "44".repeat(32),
				unblindFailed: true,
			});
			await setCursor(202);
			const calls = mockNetwork({
				events: [confirmed(validTx.txid, parentTxHex)],
				published: {
					[validTx.txid]: {
						hex: validTx.rawHex,
						status: { block_height: 252, block_time: 1700000000, confirmed: true },
					},
				},
			});

			// 1. Plain sync past the cursor: nothing is retried, the record stays failed.
			await sync();
			expect(calls.filter((c) => c.url.hostname !== "localhost")).toHaveLength(0);
			expect((await tracked(validTx.txid))?.unblindFailed).toBe(true);

			// 2. Rescan resets the cursor, so the event is fetched and verified again.
			await rescanFromScanNode({ ...account, birthdayHeight: 100 });
			await sync();

			expect(await tracked(validTx.txid)).toMatchObject({
				amountSats: PAYMENT_SATS.toString(),
				unblindFailed: false,
			});
		});
	});

	describe("following the node", () => {
		const follow = (over: Partial<typeof account> = {}) =>
			followScanNode({ ...account, ...over, delaysMs: { poll: 1, retry: 1 } });

		it("asks again until the node has searched every block, then applies what it found", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x31);
			let asked = 0;
			mockNetwork({
				events: [found(1, validTx.txid, [parentTxHex])],
				published: { [validTx.txid]: { hex: validTx.rawHex } },
				route: (call) =>
					isAccountStatus(call) && ++asked < 4
						? json({ ...LIVE_STATUS, backfillHeight: 100 + asked, state: "backfilling" })
						: null,
			});

			expect(await follow()).toBe("synced");

			expect(asked).toBe(4);
			expect(await tracked(validTx.txid)).toBeDefined();
			expect(getSilentPaymentLocalScanProgress(chain.id, address)).toMatchObject({
				currentHeight: 300,
				state: "synced",
			});
		});

		it("stops when the user goes back to the wallet's own scan", async () => {
			mockNetwork({
				route: (call) =>
					isAccountStatus(call) ? json({ ...LIVE_STATUS, state: "backfilling" }) : null,
			});
			const running = follow();
			retargetScanNodeFollow(base, address);

			expect(await running).toBe("stopped");
		});

		it("says why the node cannot be used, and goes on once it answers", async () => {
			let asked = 0;
			const seen: Array<string | undefined> = [];
			mockNetwork({
				route: (call) => {
					if (!isAccountStatus(call)) return null;
					seen.push(getSilentPaymentLocalScanProgress(chain.id, address)?.errorMessage);
					if (++asked === 1) throw new TypeError("fetch failed");
					return null;
				},
			});

			expect(await follow()).toBe("synced");
			expect(seen[1]).toContain("unreachable");
		});

		it("times a rescan in the node's mode", async () => {
			mockNetwork();
			await rescanFromScanNode({ ...account, birthdayHeight: 101 });
			expect((await getSilentPaymentScanTimings(chain.id, address)).running?.mode).toBe(
				"scan-node",
			);

			await follow();

			const { last, running } = await getSilentPaymentScanTimings(chain.id, address);
			expect(running).toBeUndefined();
			expect(last["scan-node"]).toMatchObject({ blocks: 200, fromHeight: 101 });
		});
	});

	describe("changing from and to the wallet's own scan", () => {
		it("makes the node search for labels and blocks the wallet knows and it does not", async () => {
			await saveSilentPaymentBirthday(chain.id, address, 50);
			await updateSilentPaymentLabels(chain.id, address, () => [
				{ address: "tlqsp1label", createdAt: 0, index: 2, name: "Shop" },
			]);
			const calls = mockNetwork({
				route: (call) =>
					isAccountStatus(call) ? json({ ...LIVE_STATUS, labelIndices: [0, 5] }) : null,
			});

			await sync();

			const patch = calls.find((c) => c.method === "PATCH")!;
			expect(JSON.parse(patch.body!)).toEqual({ birthdayHeight: 50, labelIndices: [0, 2, 5] });
		});

		it("starts at the node's first block and says what is missing below it", async () => {
			await saveSilentPaymentBirthday(chain.id, address, 5);
			let registered = false;
			const calls = mockNetwork({
				route: (call) => {
					if (call.method === "PUT") registered = true;
					if (!isAccountStatus(call)) return null;
					return registered ? json({ ...LIVE_STATUS, birthdayHeight: 10 }) : json({}, 404);
				},
			});

			await sync();

			expect(JSON.parse(calls.find((c) => c.method === "PUT")!.body!).birthdayHeight).toBe(10);
			expect(getSilentPaymentLocalScanProgress(chain.id, address)?.missingBelow).toBe(10);
		});

		it("settles outputs a cut short wallet scan kept out of the balance", async () => {
			const txid = "a7".repeat(32);
			await saveUtxo(txid, { spendUnverified: true });
			mockNetwork();

			expect(await sync()).toBe("synced");

			expect((await tracked(txid))?.spendUnverified).toBeUndefined();
		});

		it("does not read another node's event numbers", async () => {
			await saveSilentPaymentNodeCursor(chain.id, address, {
				nodeUrl: "https://other.example",
				seq: 99,
			});
			expect(await cursor()).toBe(0);
		});
	});

	describe("the scan key", () => {
		it("goes nowhere without consent to this very node", async () => {
			const calls = mockNetwork();
			for (const consentedScanNodeUrl of [undefined, "https://other.example"]) {
				const settings = {
					...chain.settings,
					silentPaymentsScan: { ...chain.settings.silentPaymentsScan!, consentedScanNodeUrl },
				};
				await expect(
					syncFromScanNode({ ...account, chain: { ...chain, settings } }),
				).rejects.toThrow("consent");
			}
			expect(calls).toHaveLength(0);
		});

		it("is not registered again by a sync that follows the deletion", async () => {
			mockNetwork();
			await deleteFromScanNode(account);
			const calls = mockNetwork({
				route: (call) => (isAccountStatus(call) ? json({}, 404) : null),
			});

			await expect(sync()).rejects.toThrow("just deleted");

			expect(calls.some((c) => c.method === "PUT")).toBe(false);
		});

		it("a payment in a block the explorer does not have yet is asked about again", async () => {
			const { parentTxHex, validTx } = buildPaymentTx(keys, 0x32);
			mockNetwork({
				events: [
					{
						...confirmed(validTx.txid, parentTxHex),
						blockTime: Math.floor(Date.now() / 1000) - 30,
					},
				],
			});

			expect(await sync()).toBe("waiting");
			expect(await cursor()).toBe(0);
		});
	});
});
