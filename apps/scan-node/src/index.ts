import { pointMultiplierBackend } from "@humid/sp-core/native";

import { LocalKmsProvider } from "./accounts/kms";
import { ELIP352_ACTIVATION } from "./accounts/validation";
import { BackfillWorker } from "./backfill/backfillWorker";
import { loadConfig } from "./config";
import { createDatabase } from "./db";
import { HttpElementsRpcClient } from "./elements/rpcClient";
import { ChainIngestor } from "./ingest/ingestor";
import { nodeStatus } from "./ingest/nodeStatus";
import { logger } from "./logger/sanitizedLogger";
import { RetentionWorker } from "./maintenance/retentionWorker";
import { AccountMatcher } from "./matcher/matcher";
import { SpendTracker } from "./matcher/spendTracker";
import { createServer } from "./server";
import { mempoolTweakCache } from "./tweaks/tweakCache";

export * from "./accounts";
export * from "./auth";
export * from "./backfill";
export * from "./config";
export * from "./db";
export * from "./delivery";
export * from "./elements";
export * from "./ingest";
export * from "./logger/sanitizedLogger";
export * from "./maintenance/retentionWorker";
export * from "./matcher";
export * from "./server";
export * from "./tweaks";

export async function main() {
	const config = loadConfig();
	if (!process.env.START_HEIGHT) {
		// Nothing below the network's scanning floor can be registered, so indexing starts there
		// rather than at genesis (millions of blocks on mainnet).
		config.startHeight = ELIP352_ACTIVATION[config.network] ?? 0;
	}
	logger.info(
		`Starting Silent Payments Scan Node on ${config.network} from height ${config.startHeight}...`,
	);
	logger.info(`Curve arithmetic: ${pointMultiplierBackend()}`);

	const db = createDatabase(config.dbPath);
	if (!config.kmsLocalMasterKey || !/^[0-9a-f]{64}$/i.test(config.kmsLocalMasterKey)) {
		throw new Error(
			"KMS_LOCAL_MASTER_KEY (64 hex) is required; refusing to start with an ephemeral KEK",
		);
	}
	const kms = new LocalKmsProvider(config.kmsLocalMasterKey);

	const rpcClient = new HttpElementsRpcClient({
		url: config.elementsdRpcUrl,
		user: config.elementsdRpcUser,
		pass: config.elementsdRpcPass,
	});

	const matcher = new AccountMatcher(db, kms);
	const spendTracker = new SpendTracker(db);

	const backfillWorker = new BackfillWorker(db, kms, rpcClient, {
		blockBatchSize: config.backfillBatchSize,
		pollIntervalMs: config.backfillPollIntervalMs,
	});

	const retentionWorker = new RetentionWorker(db, {
		retentionMonths: config.retentionMonths,
		onAccountPruned: (id) => matcher.evictAccount(id),
	});

	const ingestor = new ChainIngestor(rpcClient, db, nodeStatus, mempoolTweakCache, {
		startHeight: config.startHeight,
		network: config.network,
		matcher,
		spendTracker,
	});

	const serverApp = createServer({
		config,
		db,
		status: nodeStatus,
		kms,
		rpcClient,
		onAccountChanged: (id) => {
			matcher.evictAccount(id);
			backfillWorker.wake();
		},
	});

	const server = serverApp.listen();
	logger.info(`Scan node HTTP server listening on ${server.hostname}:${server.port}`);

	// Start background workers
	ingestor.start();
	backfillWorker.start();
	retentionWorker.start();

	const shutdown = () => {
		logger.info("Gracefully shutting down scan-node...");
		ingestor.stop();
		backfillWorker.stop();
		retentionWorker.stop();
		server.stop();
		matcher.clearKeyCache();
		db.close();
		process.exit(0);
	};

	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

if (import.meta.main) {
	main().catch((err) => {
		logger.error("Fatal startup error in scan node", err);
		process.exit(1);
	});
}
