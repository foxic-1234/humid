import type { TweakServerNetwork } from "./elements/rpcClient";

export type TweakServerConfig = {
	network: TweakServerNetwork;
	host: string;
	port: number;
	dbPath: string;
	rpcUrl: string;
	rpcUser?: string;
	rpcPass?: string;
	/** The first block indexed on an empty database. */
	startHeight: number;
	/** The asset explicit fees are counted in; set for regtest. */
	policyAsset?: string;
	batchSize: number;
	rpcConcurrency: number;
	pollIntervalMs: number;
	/** How often the mempool is read; it is served as of the last read. */
	mempoolPollIntervalMs: number;
	requestsPerMinute: number;
	/**
	 * Reverse proxies in front of the server, each adding the address it was asked from to
	 * `X-Forwarded-For`; 0 when clients connect directly, and the header is then ignored.
	 */
	trustedProxyHops: number;
};

const POLICY_ASSETS: Partial<Record<TweakServerNetwork, string>> = {
	mainnet: "6f0279e9ed041c3d710a9f57d0c02928416460c4b722ae3457a11eec381c526d",
	testnet: "144c654344aa716d6f3abcc1ca90e5641e4e2a7f633bc09fe3baf64585819a49",
};

function int(env: Record<string, string | undefined>, name: string, fallback: number): number {
	const raw = env[name];
	if (raw === undefined || raw === "") return fallback;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
	}
	return value;
}

export function loadConfig(
	env: Record<string, string | undefined> = process.env,
): TweakServerConfig {
	const network = (env.NETWORK ?? "testnet") as TweakServerNetwork;
	if (!["mainnet", "testnet", "regtest"].includes(network)) {
		throw new Error(`NETWORK must be mainnet, testnet or regtest, got "${network}"`);
	}
	return {
		network,
		host: env.HOST ?? "127.0.0.1",
		port: int(env, "PORT", 3352),
		dbPath: env.DB_PATH ?? `tweak-server-${network}.db`,
		rpcUrl: env.ELEMENTSD_RPC_URL ?? "http://127.0.0.1:7041",
		rpcUser: env.ELEMENTSD_RPC_USER,
		rpcPass: env.ELEMENTSD_RPC_PASS,
		startHeight: int(env, "START_HEIGHT", 0),
		policyAsset: env.POLICY_ASSET || POLICY_ASSETS[network],
		batchSize: int(env, "BATCH_SIZE", 100),
		rpcConcurrency: Math.max(1, int(env, "RPC_CONCURRENCY", 8)),
		pollIntervalMs: int(env, "POLL_INTERVAL_MS", 5000),
		mempoolPollIntervalMs: Math.max(1000, int(env, "MEMPOOL_POLL_INTERVAL_MS", 3000)),
		requestsPerMinute: int(env, "REQUESTS_PER_MINUTE", 600),
		trustedProxyHops: int(env, "TRUSTED_PROXY_HOPS", 0),
	};
}
