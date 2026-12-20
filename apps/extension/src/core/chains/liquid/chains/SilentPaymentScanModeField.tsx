import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { accountsClient } from "@/core/accounts/application/accounts-rpc/client";
import type { SilentPaymentScanStatusResult } from "@/core/accounts/application/accounts-rpc/model/types";
import { cn } from "@/theme/utils.ts";
import { UiButton } from "@/ui/UiButton/base";
import { UiField, UiFieldDescription, UiFieldLabel } from "@/ui/UiField";
import { UiInput } from "@/ui/UiInput/base";
import { UiRadioGroup, UiRadioGroupItem } from "@/ui/UiRadioGroup";

import { checkScanServer } from "../presentation/checkScanServer";
import {
	consentedScanNodeUrl,
	normalizeScanNodeUrl,
	normalizeTweakServerUrl,
} from "../silent-payments/scanSource";
import type {
	LiquidChainRecord,
	SilentPaymentScanMode,
	SilentPaymentsScanSettings,
} from "./LiquidChainRecord";

const MODES: Array<{ mode: SilentPaymentScanMode; summary: string; title: string }> = [
	{
		mode: "wallet",
		summary: "No server needed. A long history takes hours.",
		title: "This wallet only",
	},
	{
		mode: "tweak-server",
		summary: "Fast. The server sends public block data and never sees your keys.",
		title: "Tweak server",
	},
	{
		mode: "scan-node",
		summary: "The server searches for you. It sees which payments are yours.",
		title: "Scan node",
	},
];

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** "0.8 s", "42 s", "3 min 5 s", "2 h 10 min". */
function formatDuration(seconds: number): string {
	if (seconds < 10) return `${seconds.toFixed(1)} s`;
	const whole = Math.round(seconds);
	if (whole < 60) return `${whole} s`;
	if (whole < 3600) return `${Math.floor(whole / 60)} min ${whole % 60} s`;
	return `${Math.floor(whole / 3600)} h ${Math.floor((whole % 3600) / 60)} min`;
}

function formatRate(blocksPerSecond: number): string {
	return blocksPerSecond >= 10
		? Math.round(blocksPerSecond).toLocaleString("en-US")
		: blocksPerSecond.toFixed(1);
}

/**
 * Who finds the account's Silent Payments: the wallet alone, the wallet with a tweak server, or a
 * scan node. A choice is saved and takes effect at once, apart from the page's Save button; the
 * last rescan of each mode is timed, so they can be compared.
 */
export function SilentPaymentScanModeField({
	chain,
	onSaved,
	status,
}: {
	chain: LiquidChainRecord;
	onSaved: (scan: SilentPaymentsScanSettings | undefined) => void;
	status: SilentPaymentScanStatusResult;
}) {
	const saved = chain.settings.silentPaymentsScan;
	// The mode in use, not the saved one: a server mode without a usable server is the wallet's.
	const [chosen, setChosen] = useState<SilentPaymentScanMode>(status.mode);
	const [tweakServerUrl, setTweakServerUrl] = useState(saved?.tweakServerUrl ?? "");
	const [scanNodeUrl, setScanNodeUrl] = useState(saved?.scanNodeUrl ?? "");

	const save = useMutation({
		mutationFn: async (mode: SilentPaymentScanMode) => {
			const scan: SilentPaymentsScanSettings = {
				...saved,
				mode,
				...(mode === "tweak-server" ? { tweakServerUrl: usableUrl } : {}),
				// The button that starts this mode says what the node receives: pressing it is the consent.
				...(mode === "scan-node"
					? { consentedScanNodeUrl: usableUrl, scanNodeUrl: usableUrl }
					: {}),
			};
			await accountsClient.setSilentPaymentsScan({ chainId: chain.id, scan });
			return scan;
		},
		onSuccess: onSaved,
	});
	const remove = useMutation({
		mutationFn: () => accountsClient.deleteSilentPaymentNodeAccount({ chainId: chain.id }),
		onSuccess: () => {
			setChosen((mode) => (mode === "scan-node" ? "wallet" : mode));
			onSaved(
				saved && {
					...saved,
					consentedScanNodeUrl: undefined,
					mode: saved.mode === "scan-node" ? "wallet" : saved.mode,
				},
			);
		},
	});

	const typedUrl = chosen === "tweak-server" ? tweakServerUrl : scanNodeUrl;
	const usableUrl =
		chosen === "tweak-server"
			? normalizeTweakServerUrl(tweakServerUrl)
			: chosen === "scan-node"
				? normalizeScanNodeUrl(scanNodeUrl)
				: undefined;
	const check = useMutation({
		mutationFn: () =>
			checkScanServer(chosen as "scan-node" | "tweak-server", usableUrl!, chain.settings.network),
	});

	const consentedUrl = consentedScanNodeUrl(chain.settings);
	const inUse =
		chosen === status.mode &&
		(chosen === "wallet" ||
			(chosen === "tweak-server"
				? normalizeTweakServerUrl(saved?.tweakServerUrl) === usableUrl
				: consentedUrl === usableUrl));
	const otherNode = consentedUrl && usableUrl && consentedUrl !== usableUrl;

	const choose = (mode: SilentPaymentScanMode) => {
		setChosen(mode);
		save.reset();
		check.reset();
		// Going back to the wallet needs no server and no consent: one click.
		if (mode === "wallet" && status.mode !== "wallet") save.mutate(mode);
	};

	return (
		<UiField>
			<UiFieldLabel id="sp-scan-mode">How payments are found</UiFieldLabel>
			<UiRadioGroup
				aria-labelledby="sp-scan-mode"
				onValueChange={(mode) => choose(mode as SilentPaymentScanMode)}
				value={chosen}
			>
				{MODES.map(({ mode, summary, title }) => (
					<label
						key={mode}
						htmlFor={`sp-scan-mode-${mode}`}
						className={cn(
							"flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors",
							chosen === mode ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40",
						)}
					>
						<UiRadioGroupItem className="mt-0.5" id={`sp-scan-mode-${mode}`} value={mode} />
						<span className="flex min-w-0 flex-1 flex-col gap-0.5">
							<span className="flex items-center justify-between gap-2 text-sm font-medium">
								{title}
								{status.mode === mode ? (
									<span className="rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-500">
										In use
									</span>
								) : null}
							</span>
							<span className="text-muted-foreground text-xs">{summary}</span>
						</span>
					</label>
				))}
			</UiRadioGroup>

			{chosen !== "wallet" ? (
				<div className="flex flex-col gap-2">
					<div className="flex items-center gap-2">
						<UiInput
							aria-label={chosen === "tweak-server" ? "Tweak server URL" : "Scan node URL"}
							className="font-mono text-xs"
							onChange={(event) => {
								check.reset();
								save.reset();
								(chosen === "tweak-server" ? setTweakServerUrl : setScanNodeUrl)(
									event.target.value,
								);
							}}
							placeholder={
								chosen === "tweak-server"
									? "https://sp.example.com/testnet/tweaks"
									: "https://sp.example.com/testnet/scan"
							}
							value={typedUrl}
						/>
						<UiButton
							disabled={!usableUrl || check.isPending}
							onClick={() => check.mutate()}
							size="sm"
							type="button"
							variant="outline"
						>
							{check.isPending ? "Testing…" : "Test"}
						</UiButton>
					</div>

					{typedUrl.trim() && !usableUrl ? (
						<p className="text-destructive text-xs">
							{chosen === "scan-node"
								? "Enter an https:// address. Plain http:// works only for this computer (localhost)."
								: "Enter an http:// or https:// address."}
						</p>
					) : null}
					{check.isSuccess ? <p className="text-xs text-emerald-500">{check.data}</p> : null}
					{check.isError ? (
						<p className="text-destructive text-xs">{errorText(check.error)}</p>
					) : null}

					{chosen === "scan-node" && !inUse ? (
						<p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-relaxed">
							The node receives this account&rsquo;s scan key. Whoever runs it sees every Silent
							Payment to the account and its amount, past and future. It cannot spend your funds,
							and this wallet still checks each payment itself. Use only a node you trust.
						</p>
					) : null}
					{otherNode ? (
						<p className="text-xs text-amber-500">
							{consentedUrl} still has the scan key. Delete the account there first.
						</p>
					) : null}

					{!inUse ? (
						<UiButton
							className="self-start"
							disabled={!usableUrl || save.isPending || Boolean(otherNode)}
							onClick={() => save.mutate(chosen)}
							size="sm"
							type="button"
						>
							{save.isPending
								? "Switching…"
								: chosen === "tweak-server"
									? "Use this tweak server"
									: "Share the scan key and use this node"}
						</UiButton>
					) : null}
				</div>
			) : null}

			{save.isError ? <p className="text-destructive text-xs">{errorText(save.error)}</p> : null}

			{consentedUrl ? (
				<div className="border-border/60 flex items-center justify-between gap-3 rounded-lg border p-3">
					<p className="text-muted-foreground min-w-0 text-xs">
						<span className="text-foreground font-medium break-all">{consentedUrl}</span> has this
						account&rsquo;s scan key
						{status.mode === "scan-node" ? "." : ", even though the mode is not in use."}
					</p>
					<UiButton
						disabled={remove.isPending}
						onClick={() => remove.mutate()}
						size="sm"
						type="button"
						variant="destructive"
					>
						{remove.isPending ? "Deleting…" : "Delete from node"}
					</UiButton>
				</div>
			) : null}
			{remove.isError ? (
				<p className="text-destructive text-xs">{errorText(remove.error)}</p>
			) : null}

			<ScanTimings timings={status.timings} />
		</UiField>
	);
}

/** The last finished rescan of each mode, side by side. */
function ScanTimings({ timings }: { timings: SilentPaymentScanStatusResult["timings"] }) {
	const running = timings?.running;
	if (!timings || (!running && Object.keys(timings.last).length === 0)) return null;

	return (
		<div className="flex flex-col gap-1.5">
			<p className="text-xs font-medium">Last rescan in each mode</p>
			<table className="w-full text-xs tabular-nums">
				<thead className="text-muted-foreground text-left">
					<tr>
						<th className="font-normal">Mode</th>
						<th className="text-right font-normal">Blocks</th>
						<th className="text-right font-normal">Time</th>
						<th className="text-right font-normal">Blocks/s</th>
					</tr>
				</thead>
				<tbody>
					{MODES.map(({ mode, title }) => {
						const timing = timings.last[mode];
						const isRunning = running?.mode === mode;
						return (
							<tr key={mode}>
								<td className="py-0.5">
									{title}
									{timing?.serverFailed && !isRunning ? " *" : ""}
								</td>
								{isRunning ? (
									<td className="text-muted-foreground text-right" colSpan={3}>
										scanning from #{running.fromHeight.toLocaleString("en-US")}…
									</td>
								) : timing ? (
									<>
										<td className="text-right">{timing.blocks.toLocaleString("en-US")}</td>
										<td className="text-right">{formatDuration(timing.seconds)}</td>
										<td className="text-right">{formatRate(timing.blocks / timing.seconds)}</td>
									</>
								) : (
									<td className="text-muted-foreground text-right" colSpan={3}>
										not measured
									</td>
								)}
							</tr>
						);
					})}
				</tbody>
			</table>
			<UiFieldDescription className="text-xs">
				To compare the modes, rescan from the same block in each of them.
				{Object.values(timings.last).some((timing) => timing.serverFailed)
					? " * The server failed on the way, so the explorer served part of the blocks."
					: ""}
			</UiFieldDescription>
		</div>
	);
}
