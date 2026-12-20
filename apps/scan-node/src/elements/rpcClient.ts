import type { ElementsBlock, ElementsRpcTx } from "./types";

export interface ElementsRpcClient {
	getBlockCount(): Promise<number>;
	getBlockHash(height: number): Promise<string>;
	getBlock(hash: string, verbosity?: number): Promise<ElementsBlock>;
	getRawTransaction(txid: string, verbose?: boolean): Promise<ElementsRpcTx | string>;
	getRawMempool(): Promise<string[]>;
	getTxOut(txid: string, vout: number, includeMempool?: boolean): Promise<any | null>;
	getBlockchainInfo(): Promise<{ chain: string }>;
}

/** An error elementsd itself returned, with its JSON-RPC error code. */
export class ElementsRpcError extends Error {
	constructor(
		message: string,
		public readonly code: number,
	) {
		super(message);
		this.name = "ElementsRpcError";
	}
}

/** RPC_INVALID_ADDRESS_OR_KEY: getrawtransaction knows no such transaction. */
const RPC_INVALID_ADDRESS_OR_KEY = -5;

export function isTxNotFoundError(err: unknown): boolean {
	return err instanceof ElementsRpcError && err.code === RPC_INVALID_ADDRESS_OR_KEY;
}

type RpcErrorBody = { error?: { code: number; message: string } | null };

export interface HttpRpcClientOptions {
	url: string;
	user?: string;
	pass?: string;
	timeoutMs?: number;
}

export class HttpElementsRpcClient implements ElementsRpcClient {
	private url: string;
	private authHeader?: string;
	private timeoutMs: number;

	constructor(options: HttpRpcClientOptions) {
		this.url = options.url;
		if (options.user && options.pass) {
			const creds = btoa(`${options.user}:${options.pass}`);
			this.authHeader = `Basic ${creds}`;
		}
		this.timeoutMs = options.timeoutMs ?? 30000;
	}

	private async call<T>(method: string, params: unknown[] = []): Promise<T> {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
		};
		if (this.authHeader) {
			headers.Authorization = this.authHeader;
		}

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.timeoutMs);

		try {
			const res = await fetch(this.url, {
				method: "POST",
				headers,
				body: JSON.stringify({
					jsonrpc: "1.0",
					id: `sp-node-${Date.now()}`,
					method,
					params,
				}),
				signal: controller.signal,
			});

			if (!res.ok) {
				// elementsd answers an RPC error with HTTP 500 and the error in a JSON body.
				const text = await res.text();
				let body: RpcErrorBody | undefined;
				try {
					body = JSON.parse(text) as RpcErrorBody;
				} catch {
					// Not JSON: an HTTP-level failure (auth, proxy)
				}
				if (body?.error) {
					throw new ElementsRpcError(
						`RPC error [${body.error.code}]: ${body.error.message}`,
						body.error.code,
					);
				}
				throw new Error(`RPC request failed: ${res.status} ${res.statusText} - ${text}`);
			}

			const data = (await res.json()) as {
				result: T;
				error: { code: number; message: string } | null;
			};
			if (data.error) {
				throw new ElementsRpcError(
					`RPC error [${data.error.code}]: ${data.error.message}`,
					data.error.code,
				);
			}

			return data.result;
		} finally {
			clearTimeout(timer);
		}
	}

	async getBlockCount(): Promise<number> {
		return this.call<number>("getblockcount");
	}

	async getBlockHash(height: number): Promise<string> {
		return this.call<string>("getblockhash", [height]);
	}

	async getBlock(hash: string, verbosity = 3): Promise<ElementsBlock> {
		return this.call<ElementsBlock>("getblock", [hash, verbosity]);
	}

	async getRawTransaction(txid: string, verbose = true): Promise<ElementsRpcTx | string> {
		return this.call<ElementsRpcTx | string>("getrawtransaction", [txid, verbose]);
	}

	async getRawMempool(): Promise<string[]> {
		return this.call<string[]>("getrawmempool");
	}

	async getTxOut(txid: string, vout: number, includeMempool = false): Promise<any | null> {
		return this.call<any | null>("gettxout", [txid, vout, includeMempool]);
	}

	async getBlockchainInfo(): Promise<{ chain: string }> {
		return this.call<{ chain: string }>("getblockchaininfo");
	}
}

/** elementsd `getblockchaininfo.chain` of the two public Liquid networks. */
const PUBLIC_CHAINS: Record<string, string> = {
	"liquid-mainnet": "liquidv1",
	"liquid-testnet": "liquidtestnet",
};

/**
 * Whether elementsd runs the chain the node is configured for. Regtest chains carry custom names,
 * so liquid-regtest accepts any chain that is not one of the public networks.
 */
export function isChainForNetwork(network: string, chain: string): boolean {
	const expected = PUBLIC_CHAINS[network];
	if (expected) return chain === expected;
	return !Object.values(PUBLIC_CHAINS).includes(chain);
}
