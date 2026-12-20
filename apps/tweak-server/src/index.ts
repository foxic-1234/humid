import { pointMultiplierBackend } from "@humid/sp-core/native";

import { loadConfig } from "./config";
import { HttpElementsRpcClient } from "./elements/rpcClient";
import { Ingestor } from "./ingestor";
import { logger } from "./logger";
import { MempoolIndex } from "./mempool";
import { clientIp, createHandler } from "./server";
import { BlockStore } from "./store";

const config = loadConfig();
const store = new BlockStore(config.dbPath);
const rpc = new HttpElementsRpcClient({
	url: config.rpcUrl,
	user: config.rpcUser,
	pass: config.rpcPass,
});
const ingestor = new Ingestor(rpc, store, {
	network: config.network,
	startHeight: config.startHeight,
	policyAsset: config.policyAsset,
	batchSize: config.batchSize,
	concurrency: config.rpcConcurrency,
	pollIntervalMs: config.pollIntervalMs,
});
const mempool = new MempoolIndex(rpc, { policyAsset: config.policyAsset });
const handle = createHandler(
	store,
	{ network: config.network, requestsPerMinute: config.requestsPerMinute },
	mempool,
);

const server = Bun.serve({
	hostname: config.host,
	port: config.port,
	fetch: (req, srv) =>
		handle(req, clientIp(req, srv.requestIP(req)?.address ?? "unknown", config.trustedProxyHops)),
});
ingestor.start();

// The mempool matters only at the tip: while the index catches up it is left alone.
let mempoolTimer: ReturnType<typeof setTimeout> | undefined;
const followMempool = async () => {
	if (ingestor.synced) {
		try {
			await mempool.syncStep();
		} catch (err) {
			logger.error("Mempool step failed", err);
		}
	} else {
		mempool.ready = false;
	}
	mempoolTimer = setTimeout(followMempool, config.mempoolPollIntervalMs);
};
void followMempool();
logger.info(`Serving ${config.network} tweaks on http://${server.hostname}:${server.port}`);
logger.info(`Curve arithmetic: ${pointMultiplierBackend()}`);

const shutdown = () => {
	ingestor.stop();
	clearTimeout(mempoolTimer);
	void server.stop();
	store.close();
	process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
