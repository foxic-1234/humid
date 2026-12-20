import { z } from "zod";

import type { ChainRecord } from "@/core/chains/application/ChainRecord";

import {
	LIQUID_MAINNET_CHAIN_ID,
	LIQUID_TESTNET_CHAIN_ID,
	type LiquidChainId,
} from "../domain/LiquidChain";

export const LIQUID_CHAIN_GROUP_ID = "liquid";

export const LIQUID_CHAIN_BACKENDS = {
	ESPLORA: "esplora",
	WATERFALLS: "waterfalls",
} as const;

export const LIQUID_NETWORK_KINDS = {
	MAINNET: "mainnet",
	TESTNET: "testnet",
	REGTEST: "regtest",
} as const;

export type LiquidNetworkKind = (typeof LIQUID_NETWORK_KINDS)[keyof typeof LIQUID_NETWORK_KINDS];

/**
 * Where a search of the whole Silent Payments history starts: sp-core's `ELIP352_FIRST_BLOCK`,
 * repeated here so the settings page does not load sp-core.
 */
export const SILENT_PAYMENTS_HISTORY_START: Record<LiquidNetworkKind, number> = {
	mainnet: 3_400_000,
	testnet: 2_500_000,
	regtest: 0,
};

export type LiquidHttpHeader = { name: string; value: string };

export type LiquidChainBackend = {
	url: string;
	waterfalls?: boolean;
	utxoOnly?: boolean;
	headers?: LiquidHttpHeader[];
	timeout?: number;
	concurrency?: number;
};

/**
 * How Silent Payments are found:
 * - `wallet`: the wallet reads every block from the explorer;
 * - `tweak-server`: the wallet still checks every payment, a server hands it the block data;
 * - `scan-node`: a server with the account's scan key looks for the payments.
 */
export const SILENT_PAYMENT_SCAN_MODES = {
	WALLET: "wallet",
	TWEAK_SERVER: "tweak-server",
	SCAN_NODE: "scan-node",
} as const;

export type SilentPaymentScanMode =
	(typeof SILENT_PAYMENT_SCAN_MODES)[keyof typeof SILENT_PAYMENT_SCAN_MODES];

export type SilentPaymentsScanSettings = {
	mode: SilentPaymentScanMode;
	tweakServerUrl?: string;
	scanNodeUrl?: string;
	/**
	 * The node the user agreed to hand the scan key to. The consent covers that one node: with
	 * another `scanNodeUrl` nothing is sent until the user agrees again.
	 */
	consentedScanNodeUrl?: string;
};

export type LiquidChainSettings = {
	network: LiquidNetworkKind;
	policyAsset?: string;
	backend: LiquidChainBackend;
	explorerUrl?: string;
	/** Who finds Silent Payments; without it the wallet does, through the explorer alone. */
	silentPaymentsScan?: SilentPaymentsScanSettings;
};

export type LiquidChainRecord = ChainRecord<LiquidChainSettings> & {
	chainGroupId: typeof LIQUID_CHAIN_GROUP_ID;
	id: LiquidChainId;
};

const liquidHttpHeaderSchema = z.object({
	name: z.string(),
	value: z.string(),
});

function migrateLegacyLiquidBackend(value: unknown): unknown {
	if (value && typeof value === "object" && "kind" in value) {
		const { kind, ...rest } = value as Record<string, unknown>;

		return {
			...rest,
			waterfalls: kind === LIQUID_CHAIN_BACKENDS.WATERFALLS || rest.waterfalls === true,
		};
	}

	return value;
}

const liquidChainBackendSchema = z.preprocess(
	migrateLegacyLiquidBackend,
	z.object({
		url: z.string().min(1),
		waterfalls: z.boolean().optional(),
		utxoOnly: z.boolean().optional(),
		headers: z.array(liquidHttpHeaderSchema).optional(),
		timeout: z.number().int().min(0).max(255).optional(),
		concurrency: z.number().int().min(1).optional(),
	}),
);

const liquidChainRecordSchema = z.object({
	chainGroupId: z.literal(LIQUID_CHAIN_GROUP_ID),
	id: z.string().min(1),
	name: z.string().min(1),
	settings: z.object({
		network: z
			.enum([
				LIQUID_NETWORK_KINDS.MAINNET,
				LIQUID_NETWORK_KINDS.TESTNET,
				LIQUID_NETWORK_KINDS.REGTEST,
			])
			.optional(),
		policyAsset: z.string().min(1).optional(),
		backend: liquidChainBackendSchema,
		explorerUrl: z.string().min(1).optional(),
		silentPaymentsScan: z
			.object({
				mode: z.enum([
					SILENT_PAYMENT_SCAN_MODES.WALLET,
					SILENT_PAYMENT_SCAN_MODES.TWEAK_SERVER,
					SILENT_PAYMENT_SCAN_MODES.SCAN_NODE,
				]),
				tweakServerUrl: z.string().optional(),
				scanNodeUrl: z.string().optional(),
				consentedScanNodeUrl: z.string().optional(),
			})
			.optional(),
	}),
});

function resolveLiquidNetworkKind(
	chainId: string,
	persisted: LiquidNetworkKind | undefined,
): LiquidNetworkKind {
	if (chainId === LIQUID_MAINNET_CHAIN_ID) return LIQUID_NETWORK_KINDS.MAINNET;
	if (chainId === LIQUID_TESTNET_CHAIN_ID) return LIQUID_NETWORK_KINDS.TESTNET;
	return persisted ?? LIQUID_NETWORK_KINDS.REGTEST;
}

/**
 * Whether a chain is Liquid mainnet, by the network it is set to and not by its id: a chain the
 * user adds for mainnet (their own Esplora server, say) has an id of its own. Everything that
 * depends on the network asks this: ELIP-352 key paths and address prefixes, and the network a
 * recipient's address must belong to.
 */
export function isLiquidMainnetChain(chain: { settings: { network: LiquidNetworkKind } }): boolean {
	return chain.settings.network === LIQUID_NETWORK_KINDS.MAINNET;
}

export function parseLiquidChainRecord(value: unknown): LiquidChainRecord {
	const parsed = liquidChainRecordSchema.safeParse(value);

	if (!parsed.success) {
		throw new Error("Vault item does not match the HUMID Liquid chain model.");
	}

	const { settings } = parsed.data;

	return {
		...parsed.data,
		settings: {
			...settings,
			network: resolveLiquidNetworkKind(parsed.data.id, settings.network),
		},
	} as LiquidChainRecord;
}
