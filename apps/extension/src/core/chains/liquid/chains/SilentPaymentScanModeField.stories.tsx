import type { Meta, StoryObj } from "@storybook/react-vite";

import type { SilentPaymentScanStatusResult } from "@/core/accounts/application/accounts-rpc/model/types";

import type { LiquidChainRecord, SilentPaymentsScanSettings } from "./LiquidChainRecord";
import { SilentPaymentScanModeField } from "./SilentPaymentScanModeField";

const TWEAK_SERVER = "https://sp.example.com/testnet/tweaks";
const SCAN_NODE = "https://sp.example.com/testnet/scan";

const chain = (silentPaymentsScan?: SilentPaymentsScanSettings) =>
	({
		id: "liquid-testnet",
		name: "Liquid Testnet",
		settings: { network: "testnet", silentPaymentsScan },
	}) as LiquidChainRecord;

const status = (
	over: Partial<SilentPaymentScanStatusResult> = {},
): SilentPaymentScanStatusResult => ({
	chainId: "liquid-testnet",
	currentHeight: 2_756_600,
	isScanning: false,
	mode: "wallet",
	percentage: 100,
	state: "synced",
	tipHeight: 2_756_600,
	...over,
});

const meta = {
	title: "Chains/Liquid/SilentPaymentScanModeField",
	component: SilentPaymentScanModeField,
	render: (args) => (
		<div className="flex w-[360px] flex-col p-5">
			<SilentPaymentScanModeField {...args} />
		</div>
	),
	args: { chain: chain(), onSaved: () => {}, status: status() },
} satisfies Meta<typeof SilentPaymentScanModeField>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The default: no server, nothing to enter. */
export const WalletOnly: Story = {};

/** A tweak server in use; figures are sample data. */
export const TweakServer: Story = {
	args: {
		chain: chain({ mode: "tweak-server", tweakServerUrl: TWEAK_SERVER }),
		status: status({
			mode: "tweak-server",
			timings: {
				last: { wallet: { blocks: 1_000, finishedAt: 0, fromHeight: 2_755_600, seconds: 300 } },
				running: { fromHeight: 2_755_600, mode: "tweak-server", startedAt: 0 },
			} as SilentPaymentScanStatusResult["timings"],
		}),
	},
};

/** A node whose address is entered but not agreed to: the page says what it would receive. */
export const ScanNodeConsent: Story = {
	args: { chain: chain({ mode: "wallet", scanNodeUrl: SCAN_NODE }) },
	play: async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole("radio", { name: /scan node/i }));
	},
};

/** The node has the key although the wallet scans by itself again. */
export const KeyLeftOnNode: Story = {
	args: {
		chain: chain({ consentedScanNodeUrl: SCAN_NODE, mode: "wallet", scanNodeUrl: SCAN_NODE }),
	},
};
