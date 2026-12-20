/**
 * Database types and models for scan-node.
 */

export interface BlockRecord {
	height: number;
	hash: string;
	prevHash: string;
	timestamp: number;
}

export interface TxTweakRecord {
	txid: string;
	blockHeight: number;
	tweak: string; // 33-byte compressed hex (66 chars)
	outpointL: string; // 36-byte serialized hex (72 chars)
	/**
	 * Taproot outputs as [vout, x-only key hex], so a backfill matches without fetching the
	 * transaction; null in rows indexed before the column existed.
	 */
	outs?: Array<[number, string]> | null;
}

export interface AccountRecord {
	accountId: string; // sha256(network || scan_pubkey) hex (64 chars)
	network: string; // "liquid-mainnet" | "liquid-testnet" | "liquid-regtest"
	scanPubkey: string; // 33-byte compressed pubkey hex (66 chars)
	scanPrivEnc: string; // AES-256-GCM ciphertext + tag hex
	dekId: string; // wrapped DEK identifier / payload
	spendPubkey: string; // 33-byte compressed pubkey hex (66 chars)
	labelIndices: number[]; // Array of BIP-352 label indices
	birthdayHeight: number;
	backfillHeight: number;
	lastSeenAt: string; // ISO 8601 string
	createdAt: string; // ISO 8601 string
}

export type EventType = "found" | "confirmed" | "spent" | "reorged" | "dropped";

export interface EventRecord {
	seq: number;
	accountId: string;
	type: EventType;
	txid: string;
	vout: number;
	k: number;
	labelIndex: number | null;
	blockHeight: number | null;
	blockHash: string | null;
	blockTime?: number | null;
	spentInTxid: string | null;
	prevTxHexes?: string[] | null;
	/** Delivered with `found` and `confirmed`: the transaction, from elementsd. */
	txHex?: string;
	/** Delivered with `spent`: the spending transaction. */
	spentInTxHex?: string;
	createdAt: string;
}

export interface OutputRecord {
	accountId: string;
	txid: string;
	vout: number;
	k: number;
	labelIndex: number | null;
	blockHeight: number | null;
	blockHash: string | null;
	spentInTxid: string | null;
	spentBlockHeight?: number | null;
}

export interface DatabaseAdapter {
	// Blocks
	insertBlock(block: BlockRecord): void;
	getBlockByHeight(height: number): BlockRecord | null;
	getBlockByHash(hash: string): BlockRecord | null;
	getTipBlock(): BlockRecord | null;
	deleteBlocksAboveHeight(height: number): number;

	// Tweaks
	insertTxTweaks(tweaks: TxTweakRecord[]): void;
	getTweaksByHeight(height: number): TxTweakRecord[];
	getTweaksByHeightRange(fromHeight: number, toHeight: number): TxTweakRecord[];
	getTweakByTxid(txid: string): TxTweakRecord | null;
	deleteTweaksAboveHeight(height: number): number;

	// Accounts
	upsertAccount(account: AccountRecord): boolean;
	getAccount(accountId: string): AccountRecord | null;
	updateAccount(accountId: string, updates: Partial<AccountRecord>): void;
	deleteAccount(accountId: string): boolean;
	getAllAccounts(): AccountRecord[];
	/**
	 * Replace wrapped data keys in one transaction. A row changes only while it still holds `from`;
	 * returns how many rows changed.
	 */
	replaceAccountDekIds(updates: Array<{ accountId: string; from: string; to: string }>): number;
	getBackfillCandidates(targetHeight: number, limit?: number): AccountRecord[];

	// Events
	insertEvents(events: Omit<EventRecord, "seq">[]): EventRecord[];
	getEventsSince(accountId: string, sinceSeq: number, limit: number): EventRecord[];
	getEventsCount(accountId: string): number;
	deleteEventsAboveHeight(accountId: string, height: number): number;

	// Outputs
	upsertOutput(output: OutputRecord): void;
	findOutput(accountId: string, txid: string, vout: number): OutputRecord | null;
	findOutputsByOutpoint(txid: string, vout: number): OutputRecord[];
	markOutputSpent(
		accountId: string,
		txid: string,
		vout: number,
		spentInTxid: string,
		spentBlockHeight?: number | null,
	): void;
	getOutputsByAccount(accountId: string): OutputRecord[];
	/** Txids of matched outputs not yet in a block (seen in the mempool only). */
	getUnconfirmedOutputTxids(): string[];
	/**
	 * Delete the unconfirmed outputs of a transaction that left the mempool without being mined,
	 * with a `dropped` event for each, in one transaction. Returns the number of outputs dropped.
	 */
	dropUnconfirmedOutputs(txid: string): number;
	deleteOutputsAboveHeight(accountId: string, height: number): number;

	// Reorg & Maintenance
	reorgOutputsAndEventsAboveHeight(commonAncestorHeight: number): {
		reorgedOutputsCount: number;
		restoredSpendsCount: number;
	};
	pruneInactiveAccounts(olderThanIso: string): {
		prunedAccounts: number;
		prunedEvents: number;
		prunedOutputs: number;
		prunedAccountIds: string[];
	};
	// Auth nonces (Replay protection)
	hasNonce(accountId: string, nonce: string): boolean;
	recordNonce(accountId: string, nonce: string): boolean;
	pruneNonces(maxAgeMs: number, nowMs?: number): number;

	// Transaction support
	transaction<T>(fn: () => T): T;

	// Lifecycle
	close(): void;
}
