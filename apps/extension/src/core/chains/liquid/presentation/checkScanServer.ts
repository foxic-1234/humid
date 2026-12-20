import type { LiquidNetworkKind } from "../chains/LiquidChainRecord";

type Info = {
	network?: unknown;
	startHeight?: unknown;
	tip?: { height?: unknown } | null;
	tipHeight?: unknown;
};

const block = (height: number) => `#${height.toLocaleString("en-US")}`;

/**
 * Ask a server for its `/v1/info`, which needs no key, and say in a line what it has. Throws with a
 * message for the user if it does not answer, is another kind of server or serves another network.
 */
export async function checkScanServer(
	mode: "scan-node" | "tweak-server",
	url: string,
	network: LiquidNetworkKind,
): Promise<string> {
	const startedAt = performance.now();
	let info: Info | null;
	try {
		const res = await fetch(`${url}/v1/info`, {
			credentials: "omit",
			signal: AbortSignal.timeout(8_000),
		});
		if (!res.ok) throw new Error(`The server answered with status ${res.status}.`);
		info = (await res.json()) as Info | null;
	} catch (err) {
		if (err instanceof Error && err.message.startsWith("The server answered")) throw err;
		if (err instanceof SyntaxError) {
			throw new Error("This address answers, but not as a Humid server.", { cause: err });
		}
		throw new Error("The server does not answer.", { cause: err });
	}
	const ms = Math.round(performance.now() - startedAt);

	const isNode = typeof info?.tipHeight === "number";
	const isTweakServer = !isNode && info !== null && "tip" in info;
	if (!isNode && !isTweakServer) {
		throw new Error("This address answers, but not as a Humid server.");
	}
	if (isNode !== (mode === "scan-node")) {
		throw new Error(
			isNode
				? "This is a scan node, not a tweak server."
				: "This is a tweak server, not a scan node.",
		);
	}
	const expected = isNode ? `liquid-${network}` : network;
	if (info?.network !== expected) {
		throw new Error(`The server serves ${String(info?.network)}, this network is ${expected}.`);
	}

	const from = info.startHeight;
	const to = isNode ? info.tipHeight : info.tip?.height;
	return typeof from === "number" && typeof to === "number" && to > 0
		? `Connected in ${ms} ms. Blocks ${block(from)} to ${block(to)} are ready.`
		: `Connected in ${ms} ms, but the server has no blocks yet.`;
}
