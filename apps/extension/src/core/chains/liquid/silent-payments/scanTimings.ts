import type { SilentPaymentScanMode } from "../chains/LiquidChainRecord";
import { updateSilentPaymentScanTimings } from "./store";

// How long a rescan takes in each scan mode, so the user can compare them. Best effort: a timing
// that cannot be stored (a locked vault) never disturbs the scan.

const bestEffort = (write: Promise<void>) => write.catch(() => undefined);

/** A rescan begins; one still under way is forgotten. */
export function startScanTiming(
	chainId: string,
	silentPaymentAddress: string,
	mode: SilentPaymentScanMode,
	fromHeight: number,
): Promise<void> {
	return bestEffort(
		updateSilentPaymentScanTimings(chainId, silentPaymentAddress, ({ last }) => ({
			last,
			running: { fromHeight, mode, startedAt: Date.now() },
		})),
	);
}

/** The blocks up to `tipHeight` are scanned. A rescan that changed modes midway tells nothing. */
export function finishScanTiming(
	chainId: string,
	silentPaymentAddress: string,
	mode: SilentPaymentScanMode,
	tipHeight: number,
): Promise<void> {
	return bestEffort(
		updateSilentPaymentScanTimings(chainId, silentPaymentAddress, ({ last, running }) => {
			if (!running) return undefined;
			if (running.mode !== mode) return { last };
			const finishedAt = Date.now();
			return {
				last: {
					...last,
					[mode]: {
						blocks: Math.max(0, tipHeight - running.fromHeight + 1),
						finishedAt,
						fromHeight: running.fromHeight,
						seconds: Math.max(0.001, (finishedAt - running.startedAt) / 1000),
						...(running.serverFailed ? { serverFailed: true as const } : {}),
					},
				},
			};
		}),
	);
}

/** The tweak server failed during a rescan: the explorer served part of it. */
export function noteServerFailure(chainId: string, silentPaymentAddress: string): Promise<void> {
	return bestEffort(
		updateSilentPaymentScanTimings(chainId, silentPaymentAddress, ({ last, running }) =>
			running && !running.serverFailed
				? { last, running: { ...running, serverFailed: true } }
				: undefined,
		),
	);
}
