import { Database } from "bun:sqlite";

import type { IndexedBlock } from "./blockIndex";

export type StoredTip = { height: number; hash: string };

/**
 * Indexed blocks in SQLite, one row a block. The row keeps the block's JSON as served, so a range
 * is answered by joining rows without parsing them.
 */
export class BlockStore {
	private db: Database;

	constructor(path: string) {
		this.db = new Database(path, { create: true, strict: true });
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS blocks (
				height INTEGER PRIMARY KEY,
				hash TEXT NOT NULL,
				data TEXT NOT NULL
			);
		`);
	}

	close(): void {
		this.db.close();
	}

	tip(): StoredTip | null {
		return this.db
			.query<StoredTip, []>("SELECT height, hash FROM blocks ORDER BY height DESC LIMIT 1")
			.get();
	}

	lowest(): number | null {
		return (
			this.db
				.query<{ height: number }, []>("SELECT height FROM blocks ORDER BY height ASC LIMIT 1")
				.get()?.height ?? null
		);
	}

	hashAt(height: number): string | null {
		return (
			this.db
				.query<{ hash: string }, [number]>("SELECT hash FROM blocks WHERE height = ?")
				.get(height)?.hash ?? null
		);
	}

	/** Store blocks in one transaction: a batch lands whole or not at all. */
	insert(blocks: IndexedBlock[]): void {
		const insert = this.db.query<unknown, [number, string, string]>(
			"INSERT OR REPLACE INTO blocks (height, hash, data) VALUES (?, ?, ?)",
		);
		this.db.transaction(() => {
			for (const block of blocks) insert.run(block.height, block.hash, JSON.stringify(block));
		})();
	}

	/** Drop the blocks above `height` (a reorg replaced them); returns how many. */
	deleteAbove(height: number): number {
		return this.db.query<unknown, [number]>("DELETE FROM blocks WHERE height > ?").run(height)
			.changes;
	}

	/** The stored JSON of blocks `from..to`, in height order. */
	range(from: number, to: number): string[] {
		return this.db
			.query<{ data: string }, [number, number]>(
				"SELECT data FROM blocks WHERE height BETWEEN ? AND ? ORDER BY height ASC",
			)
			.all(from, to)
			.map((row) => row.data);
	}
}
