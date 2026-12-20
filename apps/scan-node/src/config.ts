/**
 * Scan node configuration settings.
 */

export interface ScanNodeConfig {
	port: number;
	host: string;
	network: "liquid-mainnet" | "liquid-testnet" | "liquid-regtest";
	elementsdRpcUrl: string;
	elementsdRpcUser?: string;
	elementsdRpcPass?: string;
	dbPath: string;
	kmsLocalMasterKey?: string;
	authTimestampToleranceSec: number;
	authNonceTtlSec: number;
	rateLimitReadPerMin: number;
	rateLimitReadPerAccountMin?: number;
	rateLimitWritePerMin: number;
	rateLimitRegistrationsPerIp24h: number;
	startHeight: number;
	retentionMonths: number;
	backfillBatchSize: number;
	backfillPollIntervalMs: number;
	trustedProxyHops: number;
	corsAllowedOrigins?: string[];
}

export function loadConfig(overrides: Partial<ScanNodeConfig> = {}): ScanNodeConfig {
	const network = (process.env.NETWORK || "liquid-testnet") as ScanNodeConfig["network"];
	if (!["liquid-mainnet", "liquid-testnet", "liquid-regtest"].includes(network)) {
		throw new Error(
			`Invalid network: ${network}. Must be liquid-mainnet, liquid-testnet, or liquid-regtest.`,
		);
	}

	return {
		port: Number.parseInt(process.env.PORT || "3000", 10),
		host: process.env.HOST || "0.0.0.0",
		network,
		elementsdRpcUrl: process.env.ELEMENTSD_RPC_URL || "http://127.0.0.1:7041",
		elementsdRpcUser: process.env.ELEMENTSD_RPC_USER || "user",
		elementsdRpcPass: process.env.ELEMENTSD_RPC_PASS || "pass",
		dbPath: process.env.DB_PATH || "scan-node.db",
		kmsLocalMasterKey: process.env.KMS_LOCAL_MASTER_KEY,
		authTimestampToleranceSec: Number.parseInt(
			process.env.AUTH_TIMESTAMP_TOLERANCE_SEC || "300",
			10,
		),
		authNonceTtlSec: Number.parseInt(process.env.AUTH_NONCE_TTL_SEC || "600", 10),
		rateLimitReadPerMin: Number.parseInt(process.env.RATE_LIMIT_READ_PER_MIN || "120", 10),
		rateLimitReadPerAccountMin: Number.parseInt(
			process.env.RATE_LIMIT_READ_PER_ACCOUNT_MIN || "60",
			10,
		),
		rateLimitWritePerMin: Number.parseInt(process.env.RATE_LIMIT_WRITE_PER_MIN || "10", 10),
		rateLimitRegistrationsPerIp24h: Number.parseInt(
			process.env.RATE_LIMIT_REGISTRATIONS_PER_IP_24H || "10",
			10,
		),
		startHeight: Number.parseInt(process.env.START_HEIGHT || "0", 10),
		retentionMonths: Number.parseInt(process.env.RETENTION_MONTHS || "6", 10),
		backfillBatchSize: Number.parseInt(process.env.BACKFILL_BATCH_SIZE || "100", 10),
		backfillPollIntervalMs: Number.parseInt(process.env.BACKFILL_POLL_INTERVAL_MS || "3000", 10),
		trustedProxyHops: Number.parseInt(process.env.TRUSTED_PROXY_HOPS || "0", 10),
		corsAllowedOrigins: process.env.CORS_ALLOWED_ORIGINS
			? process.env.CORS_ALLOWED_ORIGINS.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: undefined,
		...overrides,
	};
}
