import { type LiquidChainSettings, SILENT_PAYMENT_SCAN_MODES } from "../chains/LiquidChainRecord";

// Shared with the settings page: nothing here touches keys.

/** Who finds the account's Silent Payments on a chain, with a usable server if one is needed. */
export type SilentPaymentScanSource =
	| { mode: typeof SILENT_PAYMENT_SCAN_MODES.WALLET }
	| { api: string; mode: typeof SILENT_PAYMENT_SCAN_MODES.TWEAK_SERVER }
	| { mode: typeof SILENT_PAYMENT_SCAN_MODES.SCAN_NODE; nodeUrl: string };

type ScanSettings = Pick<LiquidChainSettings, "silentPaymentsScan">;

function parseServerUrl(raw: string | undefined): URL | undefined {
	if (!raw?.trim()) return undefined;
	try {
		const url = new URL(raw.trim());
		const usable =
			(url.protocol === "https:" || url.protocol === "http:") &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash;
		return usable ? url : undefined;
	} catch {
		return undefined;
	}
}

const withoutSlash = (url: URL) => url.href.replace(/\/+$/, "");

/** A tweak server's base URL as the wallet uses it; undefined if it is not an HTTP(S) URL. */
export function normalizeTweakServerUrl(raw: string | undefined): string | undefined {
	const url = parseServerUrl(raw);
	return url && withoutSlash(url);
}

/**
 * A scan node's base URL as the wallet uses it. It receives the scan key, so only HTTPS will do,
 * or plain HTTP to this very computer.
 */
export function normalizeScanNodeUrl(raw: string | undefined): string | undefined {
	const url = parseServerUrl(raw);
	if (!url) return undefined;
	const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	return url.protocol === "https:" || local ? withoutSlash(url) : undefined;
}

/** The chain's scan node, if the user agreed to hand this very node the scan key. */
export function consentedScanNodeUrl(settings: ScanSettings): string | undefined {
	const scan = settings.silentPaymentsScan;
	const nodeUrl = normalizeScanNodeUrl(scan?.scanNodeUrl);
	return nodeUrl && normalizeScanNodeUrl(scan?.consentedScanNodeUrl) === nodeUrl
		? nodeUrl
		: undefined;
}

/**
 * The chain's scan source. A server mode without a usable server, or a node without consent, falls
 * back to the wallet's own scan: payments are never left unscanned over a setting.
 */
export function resolveScanSource(settings: ScanSettings): SilentPaymentScanSource {
	const scan = settings.silentPaymentsScan;
	if (scan?.mode === SILENT_PAYMENT_SCAN_MODES.TWEAK_SERVER) {
		const url = normalizeTweakServerUrl(scan.tweakServerUrl);
		if (url) return { api: `${url}/v1`, mode: scan.mode };
	}
	if (scan?.mode === SILENT_PAYMENT_SCAN_MODES.SCAN_NODE) {
		const nodeUrl = consentedScanNodeUrl(settings);
		if (nodeUrl) return { mode: scan.mode, nodeUrl };
	}
	return { mode: SILENT_PAYMENT_SCAN_MODES.WALLET };
}

/** Two sources are the same if they name the same mode and server. */
export function scanSourceKey(source: SilentPaymentScanSource): string {
	const server =
		source.mode === "tweak-server" ? source.api : source.mode === "scan-node" ? source.nodeUrl : "";
	return `${source.mode} ${server}`;
}
