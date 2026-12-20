import type { DatabaseAdapter } from "../db/types";

export class ReplayCache {
	private seenNonces = new Map<string, number>();
	private ttlMs: number;
	private db?: DatabaseAdapter;

	constructor(ttlSec = 600, db?: DatabaseAdapter) {
		this.ttlMs = ttlSec * 1000;
		this.db = db;
	}

	private makeKey(accountId: string, nonce: string): string {
		return `${accountId.toLowerCase()}:${nonce.toLowerCase()}`;
	}

	has(accountId: string, nonce: string): boolean {
		const key = this.makeKey(accountId, nonce);
		const timestamp = this.seenNonces.get(key);
		if (timestamp !== undefined) {
			if (Date.now() - timestamp > this.ttlMs) {
				this.seenNonces.delete(key);
			} else {
				return true;
			}
		}

		if (this.db?.hasNonce) {
			const inDb = this.db.hasNonce(accountId, nonce);
			if (inDb) {
				this.seenNonces.set(key, Date.now());
				return true;
			}
		}

		return false;
	}

	record(accountId: string, nonce: string): boolean {
		const key = this.makeKey(accountId, nonce);
		const timestamp = this.seenNonces.get(key);
		if (timestamp !== undefined) {
			if (Date.now() - timestamp > this.ttlMs) {
				this.seenNonces.delete(key);
			} else {
				return false;
			}
		}

		if (this.db?.recordNonce) {
			const inserted = this.db.recordNonce(accountId, nonce);
			if (!inserted) {
				this.seenNonces.set(key, Date.now());
				return false;
			}
		} else if (this.db?.hasNonce) {
			if (this.db.hasNonce(accountId, nonce)) {
				this.seenNonces.set(key, Date.now());
				return false;
			}
		}

		this.seenNonces.set(key, Date.now());
		return true;
	}

	prune(nowOverrideMs?: number): number {
		const now = nowOverrideMs ?? Date.now();
		let pruned = 0;
		for (const [key, ts] of this.seenNonces.entries()) {
			if (now - ts > this.ttlMs) {
				this.seenNonces.delete(key);
				pruned++;
			}
		}
		if (this.db?.pruneNonces) {
			pruned += this.db.pruneNonces(this.ttlMs, now);
		}
		return pruned;
	}

	clear(): void {
		this.seenNonces.clear();
	}

	size(): number {
		return this.seenNonces.size;
	}
}

export const defaultReplayCache = new ReplayCache(600);
