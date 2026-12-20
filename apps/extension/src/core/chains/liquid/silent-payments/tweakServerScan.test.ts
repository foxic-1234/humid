import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	mock,
	setSystemTime,
} from "bun:test";

import { computeTxTweak, type SpTransaction } from "@humid/sp-core";
import { bytesToHex } from "@noble/hashes/utils.js";

import { loadLwkWasm } from "../adapters/lwk/loadLwkWasm";
import { lwk } from "../adapters/lwk/lwkWasmForTests";
import { createLiquidChainRecord } from "../chains/createBuiltInLiquidChains";
import type { LiquidChainRecord } from "../chains/LiquidChainRecord";
import { LIQUID_TESTNET_CHAIN_ID } from "../domain/LiquidChain";
import { resetExplorerLimiterForTesting } from "./explorer";
import {
	followScanSource,
	getSilentPaymentBackfill,
	getSilentPaymentBlockCursor,
	getSilentPaymentScanTimings,
	getTrackedSilentPaymentUtxos,
	getUnspentSilentPaymentUtxos,
	rescanFromExplorer,
	resetLocalScannerForTesting,
	saveTrackedSilentPaymentUtxo,
	setSpStoreVaultForTesting,
	startExplorerCatchUp,
	stopExplorerCatchUp,
	syncFromExplorer,
	tweakServerPaused,
} from "./index";
import { TWEAK_SERVER_RAW_BLOCKS_PER_WINDOW, TWEAK_SERVER_WINDOW_BLOCKS } from "./localScanner";
import {
	blockHash,
	type BlockTx,
	buildPaymentTx,
	createTestRecipientKeys,
	fakeExplorer,
	keyPair,
	PAYMENT_SATS,
	spendOf,
} from "./localScannerTestChain";
import { useMemorySpStore } from "./storeTestStorage";
import type { TweakServerBlock, TweakServerMempoolTx } from "./tweakServer";

mock.module("../adapters/lwk/loadLwkWasm", () => ({ loadLwkWasm: async () => lwk }));

type EsploraJson = {
	fee?: number;
	txid: string;
	vin: Array<{
		prevout?: { scriptpubkey?: string };
		txid: string;
		vout: number;
		witness?: string[];
	}>;
	vout: Array<{ output_index?: number; scriptpubkey: string }>;
};

const TAPROOT = /^5120[0-9a-f]{64}$/;

/** What a tweak server built from the same blocks would serve for `height`. */
function serverBlock(height: number, txs: BlockTx[]): TweakServerBlock {
	const block: TweakServerBlock = {
		height,
		hash: blockHash(height),
		prev: height === 0 ? "" : blockHash(height - 1),
		time: 1_700_000_000 + height * 60,
		txs: [],
		spends: [],
	};
	for (const { json } of txs) {
		const tx = json as EsploraJson;
		const outs = tx.vout.flatMap(
			(o, i): Array<[number, string]> =>
				TAPROOT.test(o.scriptpubkey) ? [[o.output_index ?? i, o.scriptpubkey.slice(4)]] : [],
		);
		const sp: SpTransaction = {
			txid: tx.txid,
			vin: tx.vin.map((v) => ({
				txid: v.txid,
				vout: v.vout,
				prevoutScriptPubKey: v.prevout?.scriptpubkey,
				witness: v.witness,
			})),
			vout: tx.vout.map((o, i) => ({
				outputIndex: o.output_index ?? i,
				scriptPubKey: o.scriptpubkey,
			})),
		};
		const tweak = outs.length > 0 ? computeTxTweak(sp)?.tweak : undefined;
		if (tweak) block.txs.push({ txid: tx.txid, tweak: bytesToHex(tweak), outs });
		for (const v of tx.vin) {
			if (TAPROOT.test(v.prevout?.scriptpubkey ?? "")) {
				block.spends.push([v.txid, v.vout, tx.txid, tx.fee === undefined ? null : String(tx.fee)]);
			}
		}
	}
	return block;
}

describe("Scanning a long history with a tweak server", () => {
	const keys = createTestRecipientKeys();
	const other = { scanKey: keyPair(0x33), spendKey: keyPair(0x44) };
	const address = "tlqsp1tweakserverwallet";
	const base = createLiquidChainRecord({ id: LIQUID_TESTNET_CHAIN_ID, name: "Liquid Testnet" });
	const chain: LiquidChainRecord = {
		...base,
		settings: {
			...base.settings,
			silentPaymentsScan: { mode: "tweak-server", tweakServerUrl: "https://tweaks.test/" },
		},
	};
	const realFetch = globalThis.fetch;
	const TIP = 2000;

	const recent = buildPaymentTx(keys, 0x71);
	const old = buildPaymentTx(keys, 0x72);
	/** Payments to someone else in every 25th block: candidates the decoys are picked from. */
	const othersTxs = (txsByHeight: Record<number, BlockTx[]>) => {
		const all: Record<number, BlockTx[]> = { ...txsByHeight };
		for (let h = 100; h <= TIP; h += 25) {
			all[h] = [...(all[h] ?? []), buildPaymentTx(other, (h % 200) + 1).blockTx];
		}
		return all;
	};
	const baseChain = othersTxs({ 200: [old.blockTx], 1995: [recent.blockTx] });

	type Server = {
		low?: number;
		requests: string[];
		/** Answer a blocks request before the honest server does. */
		override?: (from: number, to: number) => Response | undefined;
		down?: boolean;
		/** What `/v1/mempool` serves; without it the server answers 404, as an older one does. */
		mempool?: TweakServerMempoolTx[];
	};
	function install(txsByHeight: Record<number, BlockTx[]>, server: Server, explorer: string[]) {
		globalThis.fetch = fakeExplorer(
			TIP,
			txsByHeight,
			(path) => {
				if (!path.startsWith("/v1/")) return undefined;
				server.requests.push(path);
				if (server.down) return new Response("down", { status: 503 });
				if (path === "/v1/info") {
					return Response.json({
						network: "testnet",
						startHeight: server.low ?? 0,
						tip: { height: TIP, hash: blockHash(TIP) },
					});
				}
				if (path === "/v1/mempool" && server.mempool) {
					return Response.json({ txs: server.mempool, truncated: false });
				}
				const range = /^\/v1\/blocks\/(\d+)\/(\d+)$/.exec(path);
				if (!range) return new Response("Not found", { status: 404 });
				const [from, to] = [Number(range[1]), Number(range[2])];
				const overridden = server.override?.(from, to);
				if (overridden) return overridden;
				const blocks = [];
				for (let h = from; h <= to; h++) blocks.push(serverBlock(h, txsByHeight[h] ?? []));
				return Response.json({ blocks });
			},
			explorer,
		);
	}

	const runToEnd = async () => {
		for (let i = 0; i < 20; i++) {
			const res = await syncFromExplorer({
				chain,
				recipientKeys: keys,
				silentPaymentAddress: address,
			});
			if (res.status === "synced") return res;
		}
		throw new Error("Never synced");
	};

	beforeAll(async () => {
		await loadLwkWasm();
	});

	beforeEach(async () => {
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

	it("finds old and recent payments without listing the history's blocks", async () => {
		const server: Server = { requests: [] };
		const explorer: string[] = [];
		install(baseChain, server, explorer);
		await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });

		await runToEnd();

		const found = await getUnspentSilentPaymentUtxos(chain.id, address);
		expect(found.map((u) => u.txid).sort()).toEqual([old.validTx.txid, recent.validTx.txid].sort());
		expect(found.every((u) => u.amountSats === PAYMENT_SATS.toString())).toBe(true);

		// The history came from the server in long windows; the explorer listed none of its blocks
		// and served only a few raw ones.
		const windows = server.requests.filter((p) => p.startsWith("/v1/blocks/"));
		expect(windows.length).toBe(Math.ceil((TIP - 100 + 1) / TWEAK_SERVER_WINDOW_BLOCKS));
		expect(explorer.filter((p) => p.endsWith("/txs") || /\/txs\/\d+$/.test(p))).toEqual([]);
		const raws = explorer.filter((p) => p.endsWith("/raw"));
		expect(raws.length).toBe(windows.length * TWEAK_SERVER_RAW_BLOCKS_PER_WINDOW);
		expect(raws).toContain(`/liquidtestnet/api/block/${blockHash(200)}/raw`);
		expect(raws).toContain(`/liquidtestnet/api/block/${blockHash(1995)}/raw`);
		expect(explorer.filter((p) => p.includes("/outspend/") || p.includes("/tx/"))).toEqual([]);
	});

	it("reads a gap of a few hours from the server, and from the explorer while it is down", async () => {
		const listed = (paths: string[]) => paths.filter((p) => /\/txs(\/\d+)?$/.test(p)).length;
		const server: Server = { requests: [] };
		const explorer: string[] = [];
		install(baseChain, server, explorer);
		await rescanFromExplorer({ birthdayHeight: 1900, chain, silentPaymentAddress: address });
		await runToEnd();

		expect(server.requests).toContain("/v1/blocks/1900/2000");
		expect(listed(explorer)).toBe(0);
		expect((await getUnspentSilentPaymentUtxos(chain.id, address)).map((u) => u.txid)).toEqual([
			recent.validTx.txid,
		]);

		// A server that does not answer: the explorer lists the blocks, and the payment is found.
		useMemorySpStore();
		resetLocalScannerForTesting();
		server.down = true;
		await rescanFromExplorer({ birthdayHeight: 1900, chain, silentPaymentAddress: address });
		await runToEnd();
		expect(listed(explorer)).toBeGreaterThan(0);
		expect(await getUnspentSilentPaymentUtxos(chain.id, address)).toHaveLength(1);
	});

	it("shows an unconfirmed payment from the server's mempool, without asking the explorer", async () => {
		const unconfirmed = buildPaymentTx(keys, 0x73);
		const [indexed] = serverBlock(0, [unconfirmed.blockTx]).txs;
		const server: Server = {
			requests: [],
			mempool: [{ ...indexed!, spends: [], hex: unconfirmed.blockTx.rawHex }],
		};
		const explorer: string[] = [];
		install(baseChain, server, explorer);
		await rescanFromExplorer({ birthdayHeight: 1995, chain, silentPaymentAddress: address });

		await runToEnd();

		const tracked = await getTrackedSilentPaymentUtxos();
		const payment = tracked.find((u) => u.txid === unconfirmed.validTx.txid);
		expect(payment).toMatchObject({ confirmed: false, amountSats: PAYMENT_SATS.toString() });
		expect(server.requests).toContain("/v1/mempool");
		const fromExplorer = explorer.filter((p) => !p.startsWith("/v1/"));
		expect(fromExplorer.filter((p) => p.includes("/mempool") || p.includes("/tx/"))).toEqual([]);
	});

	it("does not download an unchanged mempool list again", async () => {
		const unconfirmed = buildPaymentTx(keys, 0x74);
		const [indexed] = serverBlock(0, [unconfirmed.blockTx]).txs;
		const server: Server = {
			requests: [],
			mempool: [{ ...indexed!, spends: [], hex: unconfirmed.blockTx.rawHex }],
		};
		install(baseChain, server, []);
		const inner = globalThis.fetch;
		const sentTags: Array<string | null> = [];
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			if (new URL(input).pathname !== "/v1/mempool") return inner(input, init);
			const tag = new Headers(init?.headers).get("If-None-Match");
			sentTags.push(tag);
			if (tag === '"list-1"') return new Response(null, { status: 304 });
			return Response.json(
				{ txs: server.mempool, truncated: false },
				{ headers: { ETag: '"list-1"' } },
			);
		}) as unknown as typeof fetch;
		await rescanFromExplorer({ birthdayHeight: 1995, chain, silentPaymentAddress: address });
		await runToEnd();

		// Past the mempool throttle.
		setSystemTime(new Date(Date.now() + 11_000));
		try {
			await syncFromExplorer({ chain, recipientKeys: keys, silentPaymentAddress: address });
			expect(sentTags).toEqual([null, '"list-1"']);
			const tracked = await getTrackedSilentPaymentUtxos();
			expect(tracked.some((u) => u.txid === unconfirmed.validTx.txid)).toBe(true);

			// A rescan forgets what it found, so it downloads the list again.
			await rescanFromExplorer({ birthdayHeight: 1995, chain, silentPaymentAddress: address });
			await syncFromExplorer({ chain, recipientKeys: keys, silentPaymentAddress: address });
			expect(sentTags).toEqual([null, '"list-1"', null]);
		} finally {
			setSystemTime();
		}
	});

	it("skips a mempool entry whose tweak is off the curve, and still takes the list's tag", async () => {
		const unconfirmed = buildPaymentTx(keys, 0x75);
		const [indexed] = serverBlock(0, [unconfirmed.blockTx]).txs;
		// x = 5 is not the x-coordinate of any point.
		const offCurve = `02${"00".repeat(31)}05`;
		const server: Server = {
			requests: [],
			mempool: [{ ...indexed!, tweak: offCurve, spends: [], hex: unconfirmed.blockTx.rawHex }],
		};
		install(baseChain, server, []);
		const inner = globalThis.fetch;
		const sentTags: Array<string | null> = [];
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			if (new URL(input).pathname !== "/v1/mempool") return inner(input, init);
			sentTags.push(new Headers(init?.headers).get("If-None-Match"));
			return Response.json(
				{ txs: server.mempool, truncated: false },
				{ headers: { ETag: '"list-2"' } },
			);
		}) as unknown as typeof fetch;
		await rescanFromExplorer({ birthdayHeight: 1995, chain, silentPaymentAddress: address });
		await runToEnd();
		setSystemTime(new Date(Date.now() + 11_000));
		try {
			await syncFromExplorer({ chain, recipientKeys: keys, silentPaymentAddress: address });
		} finally {
			setSystemTime();
		}

		expect(sentTags).toEqual([null, '"list-2"']);
		const tracked = await getTrackedSilentPaymentUtxos();
		expect(tracked.some((u) => u.txid === unconfirmed.validTx.txid)).toBe(false);
	});

	it("reads the mempool from the explorer when the server has none", async () => {
		const server: Server = { requests: [] };
		const explorer: string[] = [];
		install(baseChain, server, explorer);
		await rescanFromExplorer({ birthdayHeight: 1995, chain, silentPaymentAddress: address });

		await runToEnd();

		expect(server.requests).toContain("/v1/mempool");
		expect(explorer.some((p) => p.endsWith("/mempool/txids"))).toBe(true);
		// An older server, not a broken one: its blocks are still used.
		expect(tweakServerPaused(chain)).toBe(false);
	});

	it("fetches as many raw blocks for a window that pays the wallet as for one that does not", async () => {
		const server: Server = { requests: [] };
		const explorer: string[] = [];
		install(baseChain, server, explorer);
		await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });

		await runToEnd();

		const rawHeights = explorer
			.filter((p) => p.endsWith("/raw"))
			.map((p) => {
				for (let h = 100; h <= TIP; h++) if (p.includes(blockHash(h))) return h;
				return -1;
			});
		const perWindow = new Map<number, number>();
		for (const h of rawHeights) {
			const window = Math.floor((TIP - h) / TWEAK_SERVER_WINDOW_BLOCKS);
			perWindow.set(window, (perWindow.get(window) ?? 0) + 1);
		}
		expect(new Set(perWindow.values())).toEqual(new Set([TWEAK_SERVER_RAW_BLOCKS_PER_WINDOW]));
		// Decoys are candidate blocks: ones with a transaction that could pay a Silent Payment.
		expect(rawHeights.every((h) => h % 25 === 0 || h === 200 || h === 1995)).toBe(true);
	});

	it("marks a found output spent from the server's spends, without asking", async () => {
		const spend = spendOf(recent.validTx.txid, recent.esploraTx.vout[0]!.scriptpubkey);
		const explorer: string[] = [];
		install({ ...baseChain, 1998: [spend] }, { requests: [] }, explorer);
		await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });

		await runToEnd();

		const tracked = (await getTrackedSilentPaymentUtxos()).find(
			(u) => u.txid === recent.validTx.txid,
		);
		expect(tracked).toMatchObject({
			spent: true,
			spentBlockHeight: 1998,
			spentFeeSats: "30",
			spentInTxid: (spend.json as { txid: string }).txid,
		});
		expect(explorer.filter((p) => p.includes("/outspend/") || p.includes("/tx/"))).toEqual([]);
	});

	it("reads the raw block of a spend of an output tracked before the gap", async () => {
		const spk = "5120" + "66".repeat(32);
		const trackedTxid = "96".repeat(32);
		await saveTrackedSilentPaymentUtxo({
			address: "tex1pbefore",
			amountSats: "1000",
			blockHeight: 50,
			chainId: chain.id,
			confirmed: true,
			createdAt: Date.now(),
			outputIndex: 0,
			rawAssetId: "",
			recipientAddress: address,
			scriptPubKeyHex: spk,
			spent: false,
			tweakHex: "22".repeat(32),
			txid: trackedTxid,
		});
		const spend = spendOf(trackedTxid, spk);
		const explorer: string[] = [];
		install({ ...baseChain, 1500: [spend] }, { requests: [] }, explorer);
		await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });

		await runToEnd();

		const tracked = (await getTrackedSilentPaymentUtxos()).find((u) => u.txid === trackedTxid);
		expect(tracked).toMatchObject({ spent: true, spentBlockHeight: 1500 });
		expect(explorer).toContain(`/liquidtestnet/api/block/${blockHash(1500)}/raw`);
	});

	it("reads blocks the server has not indexed from the explorer", async () => {
		const explorer: string[] = [];
		install(baseChain, { low: 1000, requests: [] }, explorer);
		await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });

		await runToEnd();

		const found = await getUnspentSilentPaymentUtxos(chain.id, address);
		expect(found.map((u) => u.txid).sort()).toEqual([old.validTx.txid, recent.validTx.txid].sort());
		expect(explorer).toContain(`/liquidtestnet/api/block/${blockHash(200)}/txs`);
		expect(explorer).not.toContain(`/liquidtestnet/api/block/${blockHash(1500)}/txs`);
	});

	it("goes on from the explorer when the server is down", async () => {
		const server: Server = { down: true, requests: [] };
		install(baseChain, server, []);
		await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });

		await runToEnd();

		const found = await getUnspentSilentPaymentUtxos(chain.id, address);
		expect(found).toHaveLength(2);
		// Asked once (for the mempool, near the tip first), then left alone for a while.
		expect(server.requests).toEqual(["/v1/mempool"]);
	});

	it("goes on from the explorer when the server sends malformed blocks", async () => {
		const server: Server = {
			override: () => Response.json({ blocks: [{ height: 1 }] }),
			requests: [],
		};
		install(baseChain, server, []);
		await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });

		await runToEnd();

		expect(await getUnspentSilentPaymentUtxos(chain.id, address)).toHaveLength(2);
		expect(server.requests.filter((p) => p.startsWith("/v1/blocks/"))).toHaveLength(1);
	});

	it("leaves a server whose blocks are not the explorer's chain", async () => {
		const forged = (from: number, to: number) => {
			const blocks: TweakServerBlock[] = [];
			for (let h = from; h <= to; h++) {
				blocks.push({
					...serverBlock(h, []),
					hash: h.toString(16).padStart(64, "f"),
					prev: (h - 1).toString(16).padStart(64, "f"),
				});
			}
			return Response.json({ blocks });
		};
		const server: Server = { override: forged, requests: [] };
		install(baseChain, server, []);
		await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });

		await runToEnd();

		// The forged chain hid both payments until the explorer took over.
		expect(await getUnspentSilentPaymentUtxos(chain.id, address)).toHaveLength(2);
	});

	it("does not ask the server about a chain on another network", async () => {
		const server: Server = { requests: [] };
		install(baseChain, server, []);
		const mainnetServer = "/v1/info";
		globalThis.fetch = ((orig) =>
			(async (input: string) =>
				new URL(input).pathname === mainnetServer
					? Response.json({
							network: "mainnet",
							startHeight: 0,
							tip: { height: 1, hash: "00".repeat(32) },
						})
					: orig(input)) as unknown as typeof fetch)(globalThis.fetch);
		await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });

		await runToEnd();

		expect(await getUnspentSilentPaymentUtxos(chain.id, address)).toHaveLength(2);
		expect(server.requests.filter((p) => p.startsWith("/v1/blocks/"))).toEqual([]);
	});

	describe("in the catch-up", () => {
		const account = { recipientKeys: keys, silentPaymentAddress: address };
		const timings = () => getSilentPaymentScanTimings(chain.id, address);

		it("takes a history longer than its cap for explorers in one run, and times the rescan", async () => {
			const server: Server = { requests: [] };
			install(baseChain, server, []);
			await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });

			const run = await syncFromExplorer({
				...account,
				catchUp: true,
				chain,
				// An explorer would stop the run after its window.
				timeBudgetMs: 60_000,
			});

			expect(run.status).toBe("synced");
			expect((await timings()).last).toEqual({
				"tweak-server": {
					blocks: TIP - 100 + 1,
					finishedAt: expect.any(Number),
					fromHeight: 100,
					seconds: expect.any(Number),
				},
			});
		});

		it("says when the explorer had to serve part of a timed rescan", async () => {
			const server: Server = { down: true, requests: [] };
			install(baseChain, server, []);
			await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });

			await runToEnd();

			expect((await timings()).last["tweak-server"]?.serverFailed).toBe(true);
			expect(tweakServerPaused(chain)).toBe(true);
		});

		it("moves to a newly chosen source without losing what it has scanned", async () => {
			const server: Server = { requests: [] };
			const explorer: string[] = [];
			install(baseChain, server, explorer);
			followScanSource(base, address);
			await rescanFromExplorer({ birthdayHeight: 100, chain: base, silentPaymentAddress: address });
			// The wallet alone gets through its first windows of the history.
			await syncFromExplorer({ ...account, chain: base, maxBlocks: 200 });
			const before = (await getSilentPaymentBackfill(chain.id, address))!;
			expect(before.nextHeight).toBeLessThan(TIP);
			expect(server.requests).toEqual([]);

			const running = startExplorerCatchUp({ ...account, chain: base, retryDelayMs: 1 });
			followScanSource(chain, address);
			// Joins the running catch-up, which reads the chain's settings before each run.
			await Promise.all([running, startExplorerCatchUp({ ...account, chain })]);

			expect(await getSilentPaymentBackfill(chain.id, address)).toBeNull();
			const highest = Math.max(
				...server.requests
					.filter((p) => p.startsWith("/v1/blocks/"))
					.map((p) => Number(p.split("/").at(-1))),
			);
			expect(highest).toBeLessThanOrEqual(before.nextHeight);
			expect(await getUnspentSilentPaymentUtxos(chain.id, address)).toHaveLength(2);
			// A rescan that changed modes midway is no measurement of either.
			expect((await timings()).last).toEqual({});
		});

		it("a change of source after a rescan does not start the rescan over", async () => {
			const server: Server = { requests: [] };
			install(baseChain, server, []);
			await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });
			followScanSource(chain, address);
			const run = syncFromExplorer({ ...account, chain });
			// Wait until the run has saved the start of its backfill, then change the source.
			while (!(await getSilentPaymentBackfill(chain.id, address))) await Promise.resolve();
			followScanSource(base, address);
			await run;

			const backfill = await getSilentPaymentBackfill(chain.id, address);
			const cursor = await getSilentPaymentBlockCursor(chain.id, address);
			expect(backfill?.topHeight ?? cursor?.height).toBe(TIP);
		});

		it("ends when a scan node takes over", async () => {
			const server: Server = { requests: [] };
			install(baseChain, server, []);
			await rescanFromExplorer({ birthdayHeight: 100, chain, silentPaymentAddress: address });
			await syncFromExplorer({ ...account, chain, maxBlocks: 60 });
			const backfill = await getSilentPaymentBackfill(chain.id, address);
			const running = startExplorerCatchUp({ ...account, chain });
			stopExplorerCatchUp(chain.id, address);

			await running;

			// What is left waits for the day the wallet scans by itself again.
			expect(backfill).not.toBeNull();
			expect(await getSilentPaymentBackfill(chain.id, address)).toEqual(backfill);
		});
	});
});
