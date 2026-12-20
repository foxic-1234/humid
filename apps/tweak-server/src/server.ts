import type { TweakServerNetwork } from "./elements/rpcClient";
import type { MempoolIndex } from "./mempool";
import type { BlockStore } from "./store";

/** Most blocks one `/v1/blocks` request returns. */
export const MAX_BLOCKS_PER_REQUEST = 1000;
/** Blocks this deep cannot change (Liquid reorgs stop at two): a client may cache their answer. */
const IMMUTABLE_DEPTH = 10;

export type ServerOptions = {
	network: TweakServerNetwork;
	/** Requests a client IP may make per minute; 0 for no limit. */
	requestsPerMinute: number;
};

/** A token bucket per client IP, refilled continuously. */
export class RateLimiter {
	private buckets = new Map<string, { tokens: number; at: number }>();

	constructor(private perMinute: number) {}

	allow(ip: string, now = Date.now()): boolean {
		if (this.perMinute <= 0) return true;
		if (this.buckets.size > 10_000) this.sweep(now);
		const bucket = this.buckets.get(ip) ?? { tokens: this.perMinute, at: now };
		bucket.tokens = Math.min(
			this.perMinute,
			bucket.tokens + ((now - bucket.at) / 60_000) * this.perMinute,
		);
		bucket.at = now;
		this.buckets.set(ip, bucket);
		if (bucket.tokens < 1) return false;
		bucket.tokens--;
		return true;
	}

	/** Forget IPs idle for a minute: their bucket is full again. */
	private sweep(now: number): void {
		for (const [ip, bucket] of this.buckets) {
			if (now - bucket.at >= 60_000) this.buckets.delete(ip);
		}
	}
}

/**
 * The client's address behind `trustedHops` reverse proxies: the entry the outermost of them added
 * to `X-Forwarded-For`. Entries left of it came with the request and prove nothing.
 */
export function clientIp(req: Request, peer: string, trustedHops: number): string {
	if (trustedHops <= 0) return peer;
	const chain = (req.headers.get("x-forwarded-for") ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	return chain.at(-trustedHops) ?? peer;
}

const CORS_HEADERS = {
	// Public chain data, no credentials: any origin (the wallet runs as an extension) may read it.
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, OPTIONS",
	"Access-Control-Allow-Headers": "If-None-Match",
	"Access-Control-Expose-Headers": "ETag",
};

/**
 * Whether `If-None-Match` names `etag`. A compressing proxy may hand the client a weak tag or one
 * with its encoding appended (`"…-zstd"`), which the client then sends back.
 */
export function namesEtag(ifNoneMatch: string | null, etag: string): boolean {
	if (!ifNoneMatch) return false;
	return ifNoneMatch
		.split(",")
		.map((tag) =>
			tag
				.trim()
				.replace(/^W\//, "")
				.replace(/-(?:gzip|zstd|br|deflate)"$/, '"'),
		)
		.includes(etag);
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...CORS_HEADERS, ...headers },
	});
}

/**
 * The server's HTTP API:
 * - `GET /v1/info`: `{ network, startHeight, tip: { height, hash } | null }`;
 * - `GET /v1/blocks/:from/:to`: `{ blocks: IndexedBlock[] }` for blocks `from..to`, in height order;
 * - `GET /v1/mempool`: `{ txs: MempoolTx[], truncated }`, the unconfirmed transactions with a
 *   Taproot output or spend; `truncated` when some are left out. 503 until the mempool is indexed;
 *   304 when `If-None-Match` names the current `ETag`.
 */
export function createHandler(
	store: BlockStore,
	options: ServerOptions,
	mempool?: Pick<MempoolIndex, "json" | "etag">,
) {
	const limiter = new RateLimiter(options.requestsPerMinute);

	return (req: Request, ip: string): Response => {
		if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
		if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
		if (!limiter.allow(ip))
			return json({ error: "Too many requests" }, 429, { "Retry-After": "60" });

		const path = new URL(req.url).pathname;
		if (path === "/v1/info") {
			return json(
				{ network: options.network, startHeight: store.lowest(), tip: store.tip() },
				200,
				{ "Cache-Control": "no-store" },
			);
		}

		if (path === "/v1/mempool") {
			const body = mempool?.json();
			const etag = mempool?.etag();
			if (!body || !etag) {
				return json({ error: "Mempool not indexed" }, 503, { "Retry-After": "10" });
			}
			// Polled every few seconds: an unchanged list costs no download.
			if (namesEtag(req.headers.get("If-None-Match"), etag)) {
				return new Response(null, {
					status: 304,
					headers: { ...CORS_HEADERS, ETag: etag, "Cache-Control": "no-store" },
				});
			}
			return json(body, 200, { "Cache-Control": "no-store", ETag: etag });
		}

		const range = /^\/v1\/blocks\/(\d{1,10})\/(\d{1,10})$/.exec(path);
		if (!range) return json({ error: "Not found" }, 404);
		const from = Number(range[1]);
		const to = Number(range[2]);
		if (to < from || to - from + 1 > MAX_BLOCKS_PER_REQUEST) {
			return json({ error: `A range holds 1 to ${MAX_BLOCKS_PER_REQUEST} blocks` }, 400);
		}
		const tip = store.tip();
		const lowest = store.lowest();
		if (!tip || lowest === null || from < lowest || to > tip.height) {
			return json({ error: "Blocks not indexed", startHeight: lowest, tip }, 404);
		}
		const blocks = store.range(from, to);
		if (blocks.length !== to - from + 1) {
			// A reorg rolled the range back between the check and the read.
			return json({ error: "Blocks not indexed" }, 404);
		}
		const immutable = tip.height - to >= IMMUTABLE_DEPTH;
		return json(`{"blocks":[${blocks.join(",")}]}`, 200, {
			"Cache-Control": immutable ? "public, max-age=86400" : "no-store",
		});
	};
}
