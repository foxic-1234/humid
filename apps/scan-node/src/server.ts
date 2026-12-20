import type { KmsProvider } from "./accounts/kms";
import {
	handleDeleteAccount,
	handleGetAccountStatus,
	handleRegisterAccount,
	handleUpdateAccount,
} from "./accounts/routes";
import { getMinBirthdayHeight, validateRegistrationPayload } from "./accounts/validation";
import { RateLimiter } from "./auth/rateLimiter";
import { ReplayCache } from "./auth/replayCache";
import { verifySchnorrSignature } from "./auth/schnorrAuth";
import type { ScanNodeConfig } from "./config";
import type { DatabaseAdapter } from "./db/types";
import { handleGetEvents } from "./delivery/eventsRoute";
import type { ElementsRpcClient } from "./elements/rpcClient";
import type { NodeStatus } from "./ingest/nodeStatus";
import { logger } from "./logger/sanitizedLogger";

export interface ServerContext {
	config: ScanNodeConfig;
	db: DatabaseAdapter;
	status: NodeStatus;
	kms: KmsProvider;
	rpcClient?: ElementsRpcClient;
	rateLimiter?: RateLimiter;
	replayCache?: ReplayCache;
	onAccountChanged?: (accountId: string) => void;
}

export function resolveClientIp(req: Request, server?: any, trustedHops = 0): string {
	const peer = server?.requestIP?.(req)?.address ?? "unknown";
	if (trustedHops <= 0) return peer;
	// Take the entry appended by the outermost trusted proxy, never the client-supplied left-most.
	const chain = (req.headers.get("x-forwarded-for") ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return chain[chain.length - trustedHops] ?? peer;
}

export function createServer(ctx: ServerContext) {
	const nonceTtlSec = Math.max(
		ctx.config?.authNonceTtlSec ?? 600,
		2 * (ctx.config?.authTimestampToleranceSec ?? 300),
	);
	const replayCache = ctx.replayCache ?? new ReplayCache(nonceTtlSec, ctx.db);
	const rateLimiter =
		ctx.rateLimiter ??
		new RateLimiter({
			readPerMin: ctx.config?.rateLimitReadPerMin,
			readPerAccountMin: ctx.config?.rateLimitReadPerAccountMin,
			writePerMin: ctx.config?.rateLimitWritePerMin,
			registrationsPerIp24h: ctx.config?.rateLimitRegistrationsPerIp24h,
		});

	const pruneIntervalMs = 60_000;
	const pruneTimer = setInterval(() => {
		replayCache.prune();
		rateLimiter.prune();
	}, pruneIntervalMs);
	if (typeof pruneTimer.unref === "function") {
		pruneTimer.unref();
	}

	function isOriginAllowed(origin: string | null, allowedOrigins?: string[]): boolean {
		if (!origin) return false;

		// 1. Browser extension schemes (Chrome, Firefox, etc.)
		if (origin.startsWith("chrome-extension://") || origin.startsWith("moz-extension://")) {
			return true;
		}

		// 2. Localhost / loopback for dev and automated tests
		try {
			const parsed = new URL(origin);
			if (
				parsed.hostname === "localhost" ||
				parsed.hostname === "127.0.0.1" ||
				parsed.hostname === "[::1]" ||
				parsed.hostname === "::1"
			) {
				return true;
			}
		} catch {
			return false;
		}

		// 3. Explicitly configured origins
		if (allowedOrigins && allowedOrigins.length > 0) {
			return allowedOrigins.includes(origin);
		}

		return false;
	}

	function createResponseHelpers(req: Request) {
		const origin = req.headers.get("origin");
		const allowed = isOriginAllowed(origin, ctx.config.corsAllowedOrigins);

		const cors: Record<string, string> = {
			"Access-Control-Allow-Methods": "GET, PUT, PATCH, DELETE, OPTIONS",
			"Access-Control-Allow-Headers": "Content-Type, X-SP-Timestamp, X-SP-Nonce, X-SP-Sig",
			Vary: "Origin",
		};

		if (allowed && origin) {
			cors["Access-Control-Allow-Origin"] = origin;
		}

		return {
			cors,
			isAllowedOrigin: allowed,
			origin,
			jsonResponse: (status: number, body: unknown) =>
				new Response(JSON.stringify(body), {
					status,
					headers: {
						"Content-Type": "application/json",
						...cors,
					},
				}),
			errorResponse: (status: number, code: string, message: string, details: unknown = null) =>
				new Response(
					JSON.stringify({
						error: {
							code,
							message,
							details,
						},
					}),
					{
						status,
						headers: {
							"Content-Type": "application/json",
							...cors,
						},
					},
				),
		};
	}

	async function fetchHandler(req: Request, server?: any): Promise<Response> {
		const { cors, isAllowedOrigin, origin, jsonResponse, errorResponse } =
			createResponseHelpers(req);
		const url = new URL(req.url);
		const method = req.method.toUpperCase();
		const path = url.pathname;
		const ip = resolveClientIp(req, server, ctx.config.trustedProxyHops);

		const MAX_REQUEST_BODY_SIZE = 16 * 1024;
		const contentLengthHeader = req.headers.get("content-length");
		if (contentLengthHeader) {
			const contentLength = Number.parseInt(contentLengthHeader, 10);
			if (contentLength > MAX_REQUEST_BODY_SIZE) {
				return errorResponse(413, "PAYLOAD_TOO_LARGE", "Request body exceeds maximum size of 16KB");
			}
		}

		async function readBoundedBody(request: Request): Promise<string> {
			const text = await request.text();
			if (text.length > MAX_REQUEST_BODY_SIZE) {
				throw new Error("PAYLOAD_TOO_LARGE");
			}
			return text;
		}

		if (method === "OPTIONS") {
			if (origin && !isAllowedOrigin) {
				return new Response(null, {
					status: 403,
					statusText: "Forbidden CORS Origin",
				});
			}
			return new Response(null, {
				status: 204,
				headers: cors,
			});
		}

		logger.debug(`${method} ${path}`);

		// Route 1: GET /v1/info (Public Health Check)
		if (method === "GET" && path === "/v1/info") {
			if (!rateLimiter.checkReadRate(ip)) {
				return errorResponse(429, "RATE_LIMITED", "Too many read requests");
			}
			const tip = ctx.db.getTipBlock();

			return jsonResponse(200, {
				version: "1.0.0",
				network: ctx.config.network,
				// The lowest birthday an account may have: nothing below it is indexed.
				startHeight: getMinBirthdayHeight(ctx.config.network, ctx.config.startHeight, tip?.height),
				tipHeight: tip?.height ?? 0,
				tipHash: tip?.hash ?? "",
				syncState: ctx.status.syncState,
			});
		}

		// Accounts Routes: /v1/accounts/:accountId(/(status|events))?
		const accountMatch = path.match(/^\/v1\/accounts\/([0-9a-fA-F]{64})(?:\/(status|events))?$/);
		if (accountMatch) {
			const accountId = accountMatch[1]!.toLowerCase();
			const subpath = accountMatch[2]; // undefined | "status" | "events"
			const isSubpath = Boolean(subpath);

			const timestampHeader = req.headers.get("X-SP-Timestamp");
			const nonceHeader = req.headers.get("X-SP-Nonce");
			const sigHeader = req.headers.get("X-SP-Sig");

			// ----------------------------------------------------
			// 3. PUT /v1/accounts/:accountId (Register)
			// ----------------------------------------------------
			if (method === "PUT" && !isSubpath) {
				const isNewAccount = ctx.db.getAccount(accountId) === null;
				if (
					!rateLimiter.checkWriteRate(ip) ||
					(isNewAccount && !rateLimiter.checkRegistrationRate(ip))
				) {
					return errorResponse(
						429,
						"RATE_LIMITED",
						isNewAccount ? "Registration quota exceeded for this IP" : "Write quota exceeded",
					);
				}

				let rawBody: string;
				try {
					rawBody = await readBoundedBody(req);
				} catch (err: any) {
					if (err?.message === "PAYLOAD_TOO_LARGE") {
						return errorResponse(
							413,
							"PAYLOAD_TOO_LARGE",
							"Request body exceeds maximum size of 16KB",
						);
					}
					throw err;
				}
				let parsedBody: any;
				try {
					parsedBody = rawBody ? JSON.parse(rawBody) : {};
				} catch {
					return errorResponse(400, "INVALID_PAYLOAD", "Malformed JSON payload");
				}

				// First validate payload so we can derive scan_pubkey for signature check
				let validated;
				try {
					validated = validateRegistrationPayload(
						accountId,
						parsedBody,
						ctx.db.getTipBlock()?.height,
						ctx.config.startHeight,
					);
				} catch (valErr: any) {
					const code = valErr.message.includes("account_id mismatch")
						? "INVALID_ACCOUNT_ID"
						: valErr.message.includes("scalar")
							? "INVALID_KEY"
							: valErr.message.includes("birthdayHeight")
								? "INVALID_BIRTHDAY"
								: "INVALID_PAYLOAD";
					return errorResponse(400, code, valErr.message);
				}

				// Verify Schnorr signature with the scan_pubkey from scanPriv
				const authResult = verifySchnorrSignature(
					method,
					path,
					rawBody,
					{
						timestamp: timestampHeader,
						nonce: nonceHeader,
						sig: sigHeader,
					},
					accountId,
					validated.scanPubkeyHex,
					{
						network: validated.network,
						replayCache,
						search: url.search,
						timestampToleranceSec: ctx.config.authTimestampToleranceSec,
					},
				);

				if (!authResult.valid) {
					return errorResponse(
						401,
						authResult.errorCode || "INVALID_SIGNATURE",
						authResult.errorMessage || "Unauthorized",
					);
				}

				const res = await handleRegisterAccount(
					accountId,
					parsedBody,
					rawBody,
					{
						timestamp: timestampHeader || undefined,
						nonce: nonceHeader || undefined,
						sig: sigHeader || undefined,
					},
					{
						db: ctx.db,
						kms: ctx.kms,
						onAccountChanged: ctx.onAccountChanged,
						config: ctx.config,
					},
				);

				return jsonResponse(res.status, res.body);
			}

			// For PATCH, DELETE, GET /status, GET /events, WS /live, account MUST exist in DB
			const existingAccount = ctx.db.getAccount(accountId);
			if (!existingAccount) {
				return errorResponse(404, "ACCOUNT_NOT_FOUND", `Account ${accountId} is not registered`);
			}

			// Read raw body if present
			let rawBody: string | null = null;
			if (method !== "GET" && method !== "DELETE") {
				try {
					rawBody = await readBoundedBody(req);
				} catch (err: any) {
					if (err?.message === "PAYLOAD_TOO_LARGE") {
						return errorResponse(
							413,
							"PAYLOAD_TOO_LARGE",
							"Request body exceeds maximum size of 16KB",
						);
					}
					throw err;
				}
			}

			// Authenticate with stored scan_pubkey (strictly via headers)
			const effectiveTimestamp = timestampHeader;
			const effectiveNonce = nonceHeader;
			const effectiveSig = sigHeader;

			const authResult = verifySchnorrSignature(
				method,
				path,
				rawBody,
				{
					timestamp: effectiveTimestamp,
					nonce: effectiveNonce,
					sig: effectiveSig,
				},
				accountId,
				existingAccount.scanPubkey,
				{
					network: existingAccount.network || ctx.config?.network,
					replayCache,
					search: url.search,
					timestampToleranceSec: ctx.config?.authTimestampToleranceSec,
				},
			);

			if (!authResult.valid) {
				return errorResponse(
					401,
					authResult.errorCode || "INVALID_SIGNATURE",
					authResult.errorMessage || "Unauthorized",
				);
			}

			// ----------------------------------------------------
			// 4. GET /v1/accounts/:accountId/status
			// ----------------------------------------------------
			if (method === "GET" && subpath === "status") {
				if (!rateLimiter.checkReadRate(ip, accountId)) {
					return errorResponse(429, "RATE_LIMITED", "Read quota exceeded");
				}
				const res = await handleGetAccountStatus(accountId, {
					db: ctx.db,
					kms: ctx.kms,
				});
				return jsonResponse(res.status, res.body);
			}

			// ----------------------------------------------------
			// 5. GET /v1/accounts/:accountId/events (Delivery Feed)
			// ----------------------------------------------------
			if (method === "GET" && subpath === "events") {
				if (!rateLimiter.checkReadRate(ip, accountId)) {
					return errorResponse(429, "RATE_LIMITED", "Read quota exceeded");
				}
				const res = await handleGetEvents(accountId, url, ctx.db, ctx.rpcClient);
				return jsonResponse(res.status, res.body);
			}

			// ----------------------------------------------------
			// 7. PATCH /v1/accounts/:accountId (Update)
			// ----------------------------------------------------
			if (method === "PATCH" && !isSubpath) {
				if (!rateLimiter.checkWriteRate(ip)) {
					return errorResponse(429, "RATE_LIMITED", "Write quota exceeded");
				}

				let parsedBody: any;
				try {
					parsedBody = rawBody ? JSON.parse(rawBody) : {};
				} catch {
					return errorResponse(400, "INVALID_PAYLOAD", "Malformed JSON payload");
				}

				const res = await handleUpdateAccount(accountId, parsedBody, {
					db: ctx.db,
					kms: ctx.kms,
					onAccountChanged: ctx.onAccountChanged,
					config: ctx.config,
				});
				return jsonResponse(res.status, res.body);
			}

			// ----------------------------------------------------
			// 8. DELETE /v1/accounts/:accountId (Revoke)
			// ----------------------------------------------------
			if (method === "DELETE" && !isSubpath) {
				if (!rateLimiter.checkWriteRate(ip)) {
					return errorResponse(429, "RATE_LIMITED", "Write quota exceeded");
				}

				const res = await handleDeleteAccount(accountId, {
					db: ctx.db,
					kms: ctx.kms,
					onAccountChanged: ctx.onAccountChanged,
				});
				return jsonResponse(res.status, res.body);
			}
		}

		return errorResponse(404, "NOT_FOUND", `Endpoint ${method} ${path} not found`);
	}

	return {
		fetch: fetchHandler,
		replayCache,
		rateLimiter,
		close() {
			clearInterval(pruneTimer);
		},
		stop() {
			clearInterval(pruneTimer);
		},
		listen() {
			return Bun.serve({
				port: ctx.config.port,
				hostname: ctx.config.host,
				maxRequestBodySize: 16 * 1024,
				fetch(req, server) {
					return fetchHandler(req, server);
				},
			});
		},
	};
}
