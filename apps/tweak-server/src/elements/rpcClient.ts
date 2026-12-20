import type { ElementsBlock, ElementsRpcTx } from "./types";

export type TweakServerNetwork = "mainnet" | "testnet" | "regtest";

export interface ElementsRpcClient {
	getBlockCount(): Promise<number>;
	getBlockHash(height: number): Promise<string>;
	/** Verbosity 3: every transaction decoded, with the prevout of each input. */
	getBlock(hash: string, verbosity: 3): Promise<ElementsBlock>;
	getBlockchainInfo(): Promise<{ chain: string }>;
	getRawMempool(): Promise<string[]>;
	/** Verbose: decoded, with its serialization in `hex`; needs `txindex` for a mined transaction. */
	getRawTransaction(txid: string): Promise<ElementsRpcTx>;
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
	private nextId = 0;

	constructor(options: HttpRpcClientOptions) {
		this.url = options.url;
		if (options.user && options.pass) {
			this.authHeader = `Basic ${btoa(`${options.user}:${options.pass}`)}`;
		}
		this.timeoutMs = options.timeoutMs ?? 30_000;
	}

	private async call<T>(method: string, params: unknown[] = []): Promise<T> {
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		if (this.authHeader) headers.Authorization = this.authHeader;

		const res = await fetch(this.url, {
			method: "POST",
			headers,
			body: JSON.stringify({ jsonrpc: "1.0", id: ++this.nextId, method, params }),
			signal: AbortSignal.timeout(this.timeoutMs),
		});
		const text = await res.text();
		let body: (RpcErrorBody & { result?: T }) | undefined;
		try {
			body = JSON.parse(text) as RpcErrorBody & { result?: T };
		} catch {
			// Not JSON: an HTTP-level failure (auth, proxy)
		}
		// elementsd answers an RPC error with HTTP 500 and the error in a JSON body.
		if (body?.error) {
			throw new ElementsRpcError(
				`RPC error [${body.error.code}]: ${body.error.message}`,
				body.error.code,
			);
		}
		if (!res.ok || !body) {
			throw new Error(`RPC ${method} failed: ${res.status} ${res.statusText}`);
		}
		return body.result as T;
	}

	getBlockCount(): Promise<number> {
		return this.call<number>("getblockcount");
	}

	getBlockHash(height: number): Promise<string> {
		return this.call<string>("getblockhash", [height]);
	}

	getBlock(hash: string, verbosity: 3): Promise<ElementsBlock> {
		return this.call<ElementsBlock>("getblock", [hash, verbosity]);
	}

	getBlockchainInfo(): Promise<{ chain: string }> {
		return this.call<{ chain: string }>("getblockchaininfo");
	}

	getRawMempool(): Promise<string[]> {
		return this.call<string[]>("getrawmempool");
	}

	getRawTransaction(txid: string): Promise<ElementsRpcTx> {
		return this.call<ElementsRpcTx>("getrawtransaction", [txid, true]);
	}
}

/** elementsd `getblockchaininfo.chain` of the two public Liquid networks. */
const PUBLIC_CHAINS: Partial<Record<TweakServerNetwork, string>> = {
	mainnet: "liquidv1",
	testnet: "liquidtestnet",
};

/**
 * Whether elementsd runs the chain the server is configured for. Regtest chains carry custom names,
 * so regtest accepts any chain that is not one of the public networks.
 */
export function isChainForNetwork(network: TweakServerNetwork, chain: string): boolean {
	const expected = PUBLIC_CHAINS[network];
	if (expected) return chain === expected;
	return !Object.values(PUBLIC_CHAINS).includes(chain);
}
