import { Database } from "bun:sqlite";

import { SCHEMA_SQL } from "./schema";
import type {
	AccountRecord,
	BlockRecord,
	DatabaseAdapter,
	EventRecord,
	OutputRecord,
	TxTweakRecord,
} from "./types";

/** Columns of an AccountRecord (labels still JSON in `labelIndicesRaw`). */
const ACCOUNT_COLUMNS = `
	account_id as accountId,
	network,
	scan_pubkey as scanPubkey,
	scan_priv_enc as scanPrivEnc,
	dek_id as dekId,
	spend_pubkey as spendPubkey,
	label_indices as labelIndicesRaw,
	birthday_height as birthdayHeight,
	backfill_height as backfillHeight,
	last_seen_at as lastSeenAt,
	created_at as createdAt`;

/** An accounts row selected with ACCOUNT_COLUMNS. */
type AccountRow = Omit<AccountRecord, "labelIndices"> & { labelIndicesRaw: string | null };

const toAccountRecord = ({ labelIndicesRaw, ...row }: AccountRow): AccountRecord => ({
	...row,
	labelIndices: JSON.parse(labelIndicesRaw || "[]"),
});

/** Columns of an OutputRecord. */
const OUTPUT_COLUMNS = `
	account_id as accountId,
	txid,
	vout,
	k,
	label_index as labelIndex,
	block_height as blockHeight,
	block_hash as blockHash,
	spent_in_txid as spentInTxid,
	spent_block_height as spentBlockHeight`;

/** Columns of a TxTweakRecord (outputs still JSON in `outsRaw`). */
const TWEAK_COLUMNS =
	"txid, block_height as blockHeight, tweak, outpoint_l as outpointL, outs as outsRaw";

type TweakRow = Omit<TxTweakRecord, "outs"> & { outsRaw: string | null };

const toTweakRecord = ({ outsRaw, ...row }: TweakRow): TxTweakRecord => ({
	...row,
	...(outsRaw ? { outs: JSON.parse(outsRaw) as Array<[number, string]> } : {}),
});

export class SqliteAdapter implements DatabaseAdapter {
	private db: Database;

	constructor(dbPath = ":memory:") {
		this.db = new Database(dbPath);
		this.db.run("PRAGMA journal_mode = WAL;");
		this.db.run("PRAGMA foreign_keys = ON;");
		this.db.run(SCHEMA_SQL);
		try {
			this.db.run("ALTER TABLE events ADD COLUMN block_time INTEGER;");
		} catch {
			// Column already exists or fresh table created from SCHEMA_SQL
		}
		try {
			// Older databases stored every found transaction; clients take transactions from Esplora.
			this.db.run("ALTER TABLE events DROP COLUMN raw_tx_hex;");
		} catch {
			// Column already gone or never created
		}
		try {
			this.db.run("ALTER TABLE tx_tweaks ADD COLUMN outs TEXT;");
		} catch {
			// Column already exists
		}
	}

	// ----------------------------------------------------
	// BLOCKS
	// ----------------------------------------------------

	insertBlock(block: BlockRecord): void {
		const stmt = this.db.prepare(`
			INSERT INTO blocks (height, hash, prev_hash, timestamp)
			VALUES ($height, $hash, $prevHash, $timestamp)
			ON CONFLICT(height) DO UPDATE SET
				hash = excluded.hash,
				prev_hash = excluded.prev_hash,
				timestamp = excluded.timestamp
		`);
		stmt.run({
			$height: block.height,
			$hash: block.hash,
			$prevHash: block.prevHash,
			$timestamp: block.timestamp,
		});
	}

	getBlockByHeight(height: number): BlockRecord | null {
		const stmt = this.db.prepare(`
			SELECT height, hash, prev_hash as prevHash, timestamp
			FROM blocks
			WHERE height = ?
		`);
		const row = stmt.get(height) as BlockRecord | null;
		return row ?? null;
	}

	getBlockByHash(hash: string): BlockRecord | null {
		const stmt = this.db.prepare(`
			SELECT height, hash, prev_hash as prevHash, timestamp
			FROM blocks
			WHERE hash = ?
		`);
		const row = stmt.get(hash) as BlockRecord | null;
		return row ?? null;
	}

	getTipBlock(): BlockRecord | null {
		const stmt = this.db.prepare(`
			SELECT height, hash, prev_hash as prevHash, timestamp
			FROM blocks
			ORDER BY height DESC
			LIMIT 1
		`);
		const row = stmt.get() as BlockRecord | null;
		return row ?? null;
	}

	deleteBlocksAboveHeight(height: number): number {
		const stmt = this.db.prepare(`DELETE FROM blocks WHERE height > ?`);
		const result = stmt.run(height);
		return result.changes;
	}

	// ----------------------------------------------------
	// TWEAKS
	// ----------------------------------------------------

	insertTxTweaks(tweaks: TxTweakRecord[]): void {
		if (tweaks.length === 0) return;
		const insertStmt = this.db.prepare(`
			INSERT INTO tx_tweaks (txid, block_height, tweak, outpoint_l, outs)
			VALUES ($txid, $blockHeight, $tweak, $outpointL, $outs)
			ON CONFLICT(txid) DO UPDATE SET
				block_height = excluded.block_height,
				tweak = excluded.tweak,
				outpoint_l = excluded.outpoint_l,
				outs = excluded.outs
		`);

		const tx = this.db.transaction((records: TxTweakRecord[]) => {
			for (const rec of records) {
				insertStmt.run({
					$txid: rec.txid,
					$blockHeight: rec.blockHeight,
					$tweak: rec.tweak,
					$outpointL: rec.outpointL,
					$outs: rec.outs ? JSON.stringify(rec.outs) : null,
				});
			}
		});

		tx(tweaks);
	}

	getTweaksByHeight(height: number): TxTweakRecord[] {
		const stmt = this.db.prepare(`
			SELECT ${TWEAK_COLUMNS}
			FROM tx_tweaks
			WHERE block_height = ?
		`);
		return (stmt.all(height) as TweakRow[]).map(toTweakRecord);
	}

	getTweaksByHeightRange(fromHeight: number, toHeight: number): TxTweakRecord[] {
		const stmt = this.db.prepare(`
			SELECT ${TWEAK_COLUMNS}
			FROM tx_tweaks
			WHERE block_height >= ? AND block_height <= ?
			ORDER BY block_height ASC
		`);
		return (stmt.all(fromHeight, toHeight) as TweakRow[]).map(toTweakRecord);
	}

	getTweakByTxid(txid: string): TxTweakRecord | null {
		const stmt = this.db.prepare(`
			SELECT ${TWEAK_COLUMNS}
			FROM tx_tweaks
			WHERE txid = ?
		`);
		const row = stmt.get(txid) as TweakRow | null;
		return row ? toTweakRecord(row) : null;
	}

	deleteTweaksAboveHeight(height: number): number {
		const stmt = this.db.prepare(`DELETE FROM tx_tweaks WHERE block_height > ?`);
		const result = stmt.run(height);
		return result.changes;
	}

	// ----------------------------------------------------
	// ACCOUNTS
	// ----------------------------------------------------

	upsertAccount(account: AccountRecord): boolean {
		const existing = this.getAccount(account.accountId);
		const stmt = this.db.prepare(`
			INSERT INTO accounts (
				account_id, network, scan_pubkey, scan_priv_enc, dek_id,
				spend_pubkey, label_indices, birthday_height, backfill_height,
				last_seen_at, created_at
			) VALUES (
				$accountId, $network, $scanPubkey, $scanPrivEnc, $dekId,
				$spendPubkey, $labelIndices, $birthdayHeight, $backfillHeight,
				$lastSeenAt, $createdAt
			)
			ON CONFLICT(account_id) DO UPDATE SET
				scan_priv_enc = excluded.scan_priv_enc,
				dek_id = excluded.dek_id,
				spend_pubkey = excluded.spend_pubkey,
				label_indices = excluded.label_indices,
				birthday_height = excluded.birthday_height,
				backfill_height = excluded.backfill_height,
				last_seen_at = excluded.last_seen_at
		`);

		stmt.run({
			$accountId: account.accountId,
			$network: account.network,
			$scanPubkey: account.scanPubkey,
			$scanPrivEnc: account.scanPrivEnc,
			$dekId: account.dekId,
			$spendPubkey: account.spendPubkey,
			$labelIndices: JSON.stringify(account.labelIndices),
			$birthdayHeight: account.birthdayHeight,
			$backfillHeight: account.backfillHeight,
			$lastSeenAt: account.lastSeenAt,
			$createdAt: account.createdAt,
		});

		return existing === null;
	}

	getAccount(accountId: string): AccountRecord | null {
		const stmt = this.db.prepare(`
			SELECT ${ACCOUNT_COLUMNS}
			FROM accounts
			WHERE account_id = ?
		`);
		const row = stmt.get(accountId) as AccountRow | null;
		return row ? toAccountRecord(row) : null;
	}

	updateAccount(accountId: string, updates: Partial<AccountRecord>): void {
		const current = this.getAccount(accountId);
		if (!current) {
			throw new Error(`Account ${accountId} not found`);
		}

		const merged: AccountRecord = {
			...current,
			...updates,
		};

		const stmt = this.db.prepare(`
			UPDATE accounts SET
				label_indices = $labelIndices,
				birthday_height = $birthdayHeight,
				backfill_height = $backfillHeight,
				last_seen_at = $lastSeenAt
			WHERE account_id = $accountId
		`);

		stmt.run({
			$accountId: accountId,
			$labelIndices: JSON.stringify(merged.labelIndices),
			$birthdayHeight: merged.birthdayHeight,
			$backfillHeight: merged.backfillHeight,
			$lastSeenAt: merged.lastSeenAt,
		});
	}

	deleteAccount(accountId: string): boolean {
		const tx = this.db.transaction(() => {
			this.db.prepare(`DELETE FROM events WHERE account_id = ?`).run(accountId);
			this.db.prepare(`DELETE FROM outputs WHERE account_id = ?`).run(accountId);
			const res = this.db.prepare(`DELETE FROM accounts WHERE account_id = ?`).run(accountId);
			return res.changes > 0;
		});

		return tx();
	}

	getAllAccounts(): AccountRecord[] {
		const rows = this.db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts`).all() as AccountRow[];
		return rows.map(toAccountRecord);
	}

	replaceAccountDekIds(updates: Array<{ accountId: string; from: string; to: string }>): number {
		const stmt = this.db.prepare(
			`UPDATE accounts SET dek_id = $to WHERE account_id = $accountId AND dek_id = $from`,
		);
		const tx = this.db.transaction(() => {
			let changed = 0;
			for (const { accountId, from, to } of updates) {
				changed += stmt.run({ $accountId: accountId, $from: from, $to: to }).changes;
			}
			return changed;
		});
		return tx();
	}

	getBackfillCandidates(targetHeight: number, limit = 50): AccountRecord[] {
		const stmt = this.db.prepare(`
			SELECT ${ACCOUNT_COLUMNS}
			FROM accounts
			WHERE backfill_height < ?
			ORDER BY ( ? - backfill_height ) ASC, last_seen_at DESC
			LIMIT ?
		`);
		const rows = stmt.all(targetHeight, targetHeight, limit) as AccountRow[];
		return rows.map(toAccountRecord);
	}

	// ----------------------------------------------------
	// EVENTS
	// ----------------------------------------------------

	insertEvents(events: Omit<EventRecord, "seq">[]): EventRecord[] {
		if (events.length === 0) return [];

		const stmt = this.db.prepare(`
			INSERT INTO events (
				account_id, type, txid, vout, k, label_index,
				block_height, block_hash, block_time, spent_in_txid, created_at
			) VALUES (
				$accountId, $type, $txid, $vout, $k, $labelIndex,
				$blockHeight, $blockHash, $blockTime, $spentInTxid, $createdAt
			) RETURNING seq
		`);

		const inserted: EventRecord[] = [];
		const tx = this.db.transaction(() => {
			for (const ev of events) {
				const res = stmt.get({
					$accountId: ev.accountId,
					$type: ev.type,
					$txid: ev.txid,
					$vout: ev.vout,
					$k: ev.k,
					$labelIndex: ev.labelIndex,
					$blockHeight: ev.blockHeight,
					$blockHash: ev.blockHash,
					$blockTime: ev.blockTime ?? null,
					$spentInTxid: ev.spentInTxid,
					$createdAt: ev.createdAt,
				}) as { seq: number };

				inserted.push({
					...ev,
					seq: res.seq,
				});
			}
		});

		tx();
		return inserted;
	}

	getEventsSince(accountId: string, sinceSeq: number, limit: number): EventRecord[] {
		const stmt = this.db.prepare(`
			SELECT 
				seq,
				account_id as accountId,
				type,
				txid,
				vout,
				k,
				label_index as labelIndex,
				block_height as blockHeight,
				block_hash as blockHash,
				block_time as blockTime,
				spent_in_txid as spentInTxid,
				created_at as createdAt
			FROM events
			WHERE account_id = ? AND seq > ?
			ORDER BY seq ASC
			LIMIT ?
		`);

		return stmt.all(accountId, sinceSeq, limit) as EventRecord[];
	}

	getEventsCount(accountId: string): number {
		const stmt = this.db.prepare(`SELECT count(*) as count FROM events WHERE account_id = ?`);
		const row = stmt.get(accountId) as { count: number };
		return row?.count ?? 0;
	}

	deleteEventsAboveHeight(accountId: string, height: number): number {
		const stmt = this.db.prepare(`
			DELETE FROM events
			WHERE account_id = ? AND block_height > ?
		`);
		const res = stmt.run(accountId, height);
		return res.changes;
	}

	// ----------------------------------------------------
	// OUTPUTS
	// ----------------------------------------------------

	upsertOutput(output: OutputRecord): void {
		const stmt = this.db.prepare(`
			INSERT INTO outputs (
				account_id, txid, vout, k, label_index, block_height, block_hash, spent_in_txid, spent_block_height
			) VALUES (
				$accountId, $txid, $vout, $k, $labelIndex, $blockHeight, $blockHash, $spentInTxid, $spentBlockHeight
			)
			ON CONFLICT(account_id, txid, vout) DO UPDATE SET
				k = excluded.k,
				label_index = excluded.label_index,
				block_height = excluded.block_height,
				block_hash = excluded.block_hash,
				spent_in_txid = excluded.spent_in_txid,
				spent_block_height = excluded.spent_block_height
		`);

		stmt.run({
			$accountId: output.accountId,
			$txid: output.txid,
			$vout: output.vout,
			$k: output.k,
			$labelIndex: output.labelIndex,
			$blockHeight: output.blockHeight,
			$blockHash: output.blockHash,
			$spentInTxid: output.spentInTxid,
			$spentBlockHeight: output.spentBlockHeight ?? null,
		});
	}

	findOutput(accountId: string, txid: string, vout: number): OutputRecord | null {
		const stmt = this.db.prepare(`
			SELECT 
				account_id as accountId,
				txid,
				vout,
				k,
				label_index as labelIndex,
				block_height as blockHeight,
				block_hash as blockHash,
				spent_in_txid as spentInTxid,
				spent_block_height as spentBlockHeight
			FROM outputs
			WHERE account_id = ? AND txid = ? AND vout = ?
		`);
		const row = stmt.get(accountId, txid, vout) as OutputRecord | null;
		return row ?? null;
	}

	findOutputsByOutpoint(txid: string, vout: number): OutputRecord[] {
		const stmt = this.db.prepare(`
			SELECT 
				account_id as accountId,
				txid,
				vout,
				k,
				label_index as labelIndex,
				block_height as blockHeight,
				block_hash as blockHash,
				spent_in_txid as spentInTxid,
				spent_block_height as spentBlockHeight
			FROM outputs
			WHERE txid = ? AND vout = ?
		`);
		return stmt.all(txid, vout) as OutputRecord[];
	}

	markOutputSpent(
		accountId: string,
		txid: string,
		vout: number,
		spentInTxid: string,
		spentBlockHeight?: number | null,
	): void {
		const stmt = this.db.prepare(`
			UPDATE outputs
			SET spent_in_txid = $spentInTxid,
			    spent_block_height = $spentBlockHeight
			WHERE account_id = $accountId AND txid = $txid AND vout = $vout
		`);
		stmt.run({
			$spentInTxid: spentInTxid,
			$spentBlockHeight: spentBlockHeight ?? null,
			$accountId: accountId,
			$txid: txid,
			$vout: vout,
		});
	}

	getOutputsByAccount(accountId: string): OutputRecord[] {
		const stmt = this.db.prepare(`
			SELECT 
				account_id as accountId,
				txid,
				vout,
				k,
				label_index as labelIndex,
				block_height as blockHeight,
				block_hash as blockHash,
				spent_in_txid as spentInTxid,
				spent_block_height as spentBlockHeight
			FROM outputs
			WHERE account_id = ?
		`);
		return stmt.all(accountId) as OutputRecord[];
	}

	getUnconfirmedOutputTxids(): string[] {
		const rows = this.db
			.prepare(`SELECT DISTINCT txid FROM outputs WHERE block_height IS NULL`)
			.all() as { txid: string }[];
		return rows.map((r) => r.txid);
	}

	dropUnconfirmedOutputs(txid: string): number {
		return this.db.transaction(() => {
			const dropped = this.db
				.prepare(`SELECT ${OUTPUT_COLUMNS} FROM outputs WHERE txid = ? AND block_height IS NULL`)
				.all(txid) as OutputRecord[];
			const insertDroppedStmt = this.db.prepare(`
				INSERT INTO events (
					account_id, type, txid, vout, k, label_index,
					block_height, block_hash, block_time, spent_in_txid, created_at
				) VALUES (
					$accountId, 'dropped', $txid, $vout, $k, $labelIndex,
					NULL, NULL, NULL, NULL, $createdAt
				)
			`);
			const now = new Date().toISOString();
			for (const out of dropped) {
				insertDroppedStmt.run({
					$accountId: out.accountId,
					$txid: out.txid,
					$vout: out.vout,
					$k: out.k,
					$labelIndex: out.labelIndex,
					$createdAt: now,
				});
			}
			this.db.prepare(`DELETE FROM outputs WHERE txid = ? AND block_height IS NULL`).run(txid);
			return dropped.length;
		})();
	}

	deleteOutputsAboveHeight(accountId: string, height: number): number {
		const stmt = this.db.prepare(`
			DELETE FROM outputs
			WHERE account_id = ? AND block_height > ?
		`);
		const res = stmt.run(accountId, height);
		return res.changes;
	}

	// ----------------------------------------------------
	// REORG & MAINTENANCE
	// ----------------------------------------------------

	reorgOutputsAndEventsAboveHeight(commonAncestorHeight: number): {
		reorgedOutputsCount: number;
		restoredSpendsCount: number;
	} {
		return this.db.transaction(() => {
			const insertReorgedStmt = this.db.prepare(`
				INSERT INTO events (
					account_id, type, txid, vout, k, label_index,
					block_height, block_hash, block_time, spent_in_txid, created_at
				) VALUES (
					$accountId, 'reorged', $txid, $vout, $k, $labelIndex,
					$blockHeight, $blockHash, NULL, $spentInTxid, $createdAt
				)
			`);
			const now = new Date().toISOString();
			const emitReorged = (outputs: OutputRecord[]) => {
				for (const out of outputs) {
					insertReorgedStmt.run({
						$accountId: out.accountId,
						$txid: out.txid,
						$vout: out.vout,
						$k: out.k,
						$labelIndex: out.labelIndex,
						$blockHeight: out.blockHeight,
						$blockHash: out.blockHash,
						$spentInTxid: out.spentInTxid,
						$createdAt: now,
					});
				}
			};

			// 1. Outputs confirmed above commonAncestorHeight: a 'reorged' event each, then delete them
			emitReorged(
				this.db
					.prepare(`SELECT ${OUTPUT_COLUMNS} FROM outputs WHERE block_height > ?`)
					.all(commonAncestorHeight) as OutputRecord[],
			);
			const reorgedOutputsCount = this.db
				.prepare(`DELETE FROM outputs WHERE block_height > ?`)
				.run(commonAncestorHeight).changes;

			// 2. Outputs spent above commonAncestorHeight: their spend left the chain too, so the
			// wallet gets a 'reorged' event carrying the spending txid, then the spend is cleared
			emitReorged(
				this.db
					.prepare(`SELECT ${OUTPUT_COLUMNS} FROM outputs WHERE spent_block_height > ?`)
					.all(commonAncestorHeight) as OutputRecord[],
			);
			const restoredSpendsCount = this.db
				.prepare(`
					UPDATE outputs
					SET spent_in_txid = NULL, spent_block_height = NULL
					WHERE spent_block_height > ?
				`)
				.run(commonAncestorHeight).changes;

			// 3. Delete events confirmed in blocks above commonAncestorHeight (excluding the 'reorged' events just added)
			this.db
				.prepare(`DELETE FROM events WHERE block_height > ? AND type != 'reorged'`)
				.run(commonAncestorHeight);

			return { reorgedOutputsCount, restoredSpendsCount };
		})();
	}

	pruneInactiveAccounts(olderThanIso: string): {
		prunedAccounts: number;
		prunedEvents: number;
		prunedOutputs: number;
		prunedAccountIds: string[];
	} {
		return this.db.transaction(() => {
			const expiredAccountsStmt = this.db.prepare(`
				SELECT account_id FROM accounts WHERE last_seen_at < ?
			`);
			const expiredRows = expiredAccountsStmt.all(olderThanIso) as { account_id: string }[];
			if (expiredRows.length === 0) {
				return { prunedAccounts: 0, prunedEvents: 0, prunedOutputs: 0, prunedAccountIds: [] };
			}
			const accountIds = expiredRows.map((r) => r.account_id);
			let prunedEvents = 0;
			let prunedOutputs = 0;
			let prunedAccounts = 0;

			const delEvents = this.db.prepare(`DELETE FROM events WHERE account_id = ?`);
			const delOutputs = this.db.prepare(`DELETE FROM outputs WHERE account_id = ?`);
			const delAccount = this.db.prepare(`DELETE FROM accounts WHERE account_id = ?`);

			for (const accId of accountIds) {
				prunedEvents += delEvents.run(accId).changes;
				prunedOutputs += delOutputs.run(accId).changes;
				prunedAccounts += delAccount.run(accId).changes;
			}

			return { prunedAccounts, prunedEvents, prunedOutputs, prunedAccountIds: accountIds };
		})();
	}

	// ----------------------------------------------------
	// AUTH NONCES (Anti-Replay)
	// ----------------------------------------------------

	hasNonce(accountId: string, nonce: string): boolean {
		const stmt = this.db.prepare(`
			SELECT 1 FROM auth_nonces
			WHERE account_id = ? AND nonce = ?
		`);
		return stmt.get(accountId.toLowerCase(), nonce.toLowerCase()) !== null;
	}

	recordNonce(accountId: string, nonce: string): boolean {
		const stmt = this.db.prepare(`
			INSERT INTO auth_nonces (account_id, nonce, created_at)
			VALUES ($accountId, $nonce, $createdAt)
			ON CONFLICT(account_id, nonce) DO NOTHING
		`);
		const result = stmt.run({
			$accountId: accountId.toLowerCase(),
			$nonce: nonce.toLowerCase(),
			$createdAt: Date.now(),
		});
		return result.changes > 0;
	}

	pruneNonces(maxAgeMs: number, nowMs?: number): number {
		const cutoff = (nowMs ?? Date.now()) - maxAgeMs;
		const stmt = this.db.prepare(`DELETE FROM auth_nonces WHERE created_at < ?`);
		const result = stmt.run(cutoff);
		return result.changes;
	}

	// ----------------------------------------------------
	// TRANSACTIONS & LIFECYCLE
	// ----------------------------------------------------

	transaction<T>(fn: () => T): T {
		return this.db.transaction(fn)();
	}

	close(): void {
		this.db.close();
	}
}
