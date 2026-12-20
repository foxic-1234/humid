import { loadConfig } from "./config";
import { HttpElementsRpcClient } from "./elements/rpcClient";
import { Ingestor } from "./ingestor";
import { logger } from "./logger";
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
const handle = createHandler(store, {
	network: config.network,
	requestsPerMinute: config.requestsPerMinute,
});

const server = Bun.serve({
	hostname: config.host,
	port: config.port,
	fetch: (req, srv) =>
		handle(req, clientIp(req, srv.requestIP(req)?.address ?? "unknown", config.trustedProxyHops)),
});
ingestor.start();
logger.info(`Serving ${config.network} tweaks on http://${server.hostname}:${server.port}`);

const shutdown = () => {
	ingestor.stop();
	void server.stop();
	store.close();
	process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
