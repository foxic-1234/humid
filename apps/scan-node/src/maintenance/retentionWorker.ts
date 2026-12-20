import type { DatabaseAdapter } from "../db/types";
import { logger } from "../logger/sanitizedLogger";

export interface RetentionWorkerOptions {
	retentionMonths?: number;
	checkIntervalMs?: number;
	onAccountPruned?: (accountId: string) => void;
}

export class RetentionWorker {
	private db: DatabaseAdapter;
	private retentionMonths: number;
	private checkIntervalMs: number;
	private onAccountPruned?: (accountId: string) => void;
	private isRunning = false;
	private timerId: any = null;

	constructor(db: DatabaseAdapter, options: RetentionWorkerOptions = {}) {
		this.db = db;
		this.retentionMonths = options.retentionMonths ?? 6;
		this.checkIntervalMs = options.checkIntervalMs ?? 24 * 60 * 60 * 1000; // 24 hours
		this.onAccountPruned = options.onAccountPruned;
	}

	getCutoffIso(): string {
		const cutoffDate = new Date();
		cutoffDate.setMonth(cutoffDate.getMonth() - this.retentionMonths);
		return cutoffDate.toISOString();
	}

	/**
	 * Run a single pass of retention pruning.
	 */
	pruneOnce(): {
		prunedAccounts: number;
		prunedEvents: number;
		prunedOutputs: number;
		prunedAccountIds: string[];
	} {
		const cutoffIso = this.getCutoffIso();
		const result = this.db.pruneInactiveAccounts(cutoffIso);

		if (result.prunedAccounts > 0) {
			for (const accId of result.prunedAccountIds) {
				this.onAccountPruned?.(accId);
			}
			logger.info(
				`Retention pruning complete: removed ${result.prunedAccounts} inactive accounts, ${result.prunedEvents} events, ${result.prunedOutputs} outputs older than ${cutoffIso}`,
			);
		} else {
			logger.debug(`Retention pruning check: 0 inactive accounts found older than ${cutoffIso}`);
		}

		return result;
	}

	start(): void {
		if (this.isRunning) return;
		this.isRunning = true;

		const poll = () => {
			if (!this.isRunning) return;
			try {
				this.pruneOnce();
			} catch (err) {
				logger.error("Error during retention pruning pass", err);
			} finally {
				if (this.isRunning) {
					this.timerId = setTimeout(poll, this.checkIntervalMs);
				}
			}
		};

		// Run first check after a brief initial delay
		this.timerId = setTimeout(poll, 10000);
	}

	stop(): void {
		this.isRunning = false;
		if (this.timerId) {
			clearTimeout(this.timerId);
			this.timerId = null;
		}
	}
}
