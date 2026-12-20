import {
	K_MAX,
	parseRawElementsTransaction,
	precomputeLabelPoints,
	type SpTransaction,
} from "@humid/sp-core";
import { matchTxForRecipient } from "@humid/sp-core/native";
import { hexToBytes } from "@noble/hashes/utils.js";

import { decryptAccountScanPriv, type KmsProvider } from "../accounts/kms";
import type {
	AccountRecord,
	DatabaseAdapter,
	EventRecord,
	OutputRecord,
	TxTweakRecord,
} from "../db/types";
import type { ElementsBlock, ElementsRpcTx } from "../elements/types";
import { logger } from "../logger/sanitizedLogger";
import { elementsTxToSpTransaction } from "../tweaks/tweakCalculator";

export interface DecryptedAccountKey {
	accountId: string;
	b_scan: Uint8Array;
	B_spend: Uint8Array;
	labelIndices: number[];
	/** [ℓ_m]G of `labelIndices`, computed once per account instead of once per transaction. */
	labelMap: Map<string, { labelIndex: number; labelTweak: bigint }>;
	birthdayHeight: number;
}

export class AccountMatcher {
	private db: DatabaseAdapter;
	private kms: KmsProvider;

	// In-memory key cache for active accounts
	private decryptedCache: Map<string, DecryptedAccountKey> = new Map();

	constructor(db: DatabaseAdapter, kms: KmsProvider) {
		this.db = db;
		this.kms = kms;
	}

	/**
	 * Decrypt and cache account scanning key.
	 */
	async getOrDecryptAccount(account: AccountRecord): Promise<DecryptedAccountKey | null> {
		const cached = this.decryptedCache.get(account.accountId);
		if (cached) {
			return cached;
		}

		try {
			const b_scan = await decryptAccountScanPriv(
				account.scanPrivEnc,
				account.dekId,
				this.kms,
				account.accountId,
			);
			const B_spend = hexToBytes(account.spendPubkey);
			const decrypted: DecryptedAccountKey = {
				accountId: account.accountId,
				b_scan,
				B_spend,
				labelIndices: account.labelIndices,
				labelMap: precomputeLabelPoints(b_scan, account.labelIndices),
				birthdayHeight: account.birthdayHeight,
			};
			this.decryptedCache.set(account.accountId, decrypted);
			return decrypted;
		} catch (err) {
			logger.error(`Failed to decrypt scanPriv for account ${account.accountId}`, err);
			return null;
		}
	}

	/**
	 * Remove and zeroize cached keys for an account.
	 */
	evictAccount(accountId: string): void {
		const cached = this.decryptedCache.get(accountId);
		if (cached) {
			cached.b_scan.fill(0);
			this.decryptedCache.delete(accountId);
		}
	}

	/**
	 * Check if an account's keys are currently cached in memory.
	 */
	hasCachedAccount(accountId: string): boolean {
		return this.decryptedCache.has(accountId);
	}

	/**
	 * Get count of accounts currently cached in memory.
	 */
	getCachedAccountsCount(): number {
		return this.decryptedCache.size;
	}

	/**
	 * Clear all cached keys and zeroize memory.
	 */
	clearKeyCache(): void {
		for (const [, key] of this.decryptedCache) {
			key.b_scan.fill(0);
		}
		this.decryptedCache.clear();
	}

	/**
	 * Get all active accounts registered on the node.
	 */
	async getActiveAccounts(): Promise<DecryptedAccountKey[]> {
		const records = this.db.getAllAccounts();
		const decrypted: DecryptedAccountKey[] = [];
		for (const acc of records) {
			const dec = await this.getOrDecryptAccount(acc);
			if (dec) {
				decrypted.push(dec);
			}
		}
		return decrypted;
	}

	/**
	 * Match a single transaction against registered accounts synchronously using provided decrypted keys.
	 */
	matchTransactionSync(
		tx: ElementsRpcTx,
		tweakHex: string,
		accounts: DecryptedAccountKey[],
		blockContext?: { height: number; hash: string; time?: number },
	): EventRecord[] {
		if (accounts.length === 0) return [];

		const tweakBytes = hexToBytes(tweakHex);
		// Parsed once for every account; matching reads only the outputs.
		let spTx: SpTransaction;
		try {
			spTx = tx.hex ? parseRawElementsTransaction(tx.hex) : elementsTxToSpTransaction(tx);
		} catch (err) {
			logger.error(`Failed to parse transaction ${tx.txid}`, err);
			return [];
		}
		const generatedEvents: EventRecord[] = [];

		for (const acc of accounts) {
			// Skip if transaction block is strictly before account birthday
			if (blockContext && blockContext.height < acc.birthdayHeight) {
				continue;
			}

			try {
				const matches = matchTxForRecipient(
					spTx,
					tweakBytes,
					acc.b_scan,
					acc.B_spend,
					acc.labelMap,
					K_MAX,
				);

				if (matches.length === 0) continue;

				for (const match of matches) {
					const existing = this.db.findOutput(acc.accountId, tx.txid, match.outputIndex);

					if (existing) {
						// Mempool -> Block confirmation transition
						if (existing.blockHeight === null && blockContext) {
							const updatedOutput: OutputRecord = {
								...existing,
								blockHeight: blockContext.height,
								blockHash: blockContext.hash,
							};
							this.db.upsertOutput(updatedOutput);

							const blockTime =
								blockContext.time ??
								(blockContext.height != null
									? (this.db.getBlockByHeight(blockContext.height)?.timestamp ?? null)
									: null);

							const confirmedEvents = this.db.insertEvents([
								{
									accountId: acc.accountId,
									type: "confirmed",
									txid: tx.txid,
									vout: match.outputIndex,
									k: match.k,
									labelIndex: match.labelIndex ?? null,
									blockHeight: blockContext.height,
									blockHash: blockContext.hash,
									blockTime,
									spentInTxid: existing.spentInTxid,
									createdAt: new Date().toISOString(),
								},
							]);

							if (confirmedEvents[0]) {
								generatedEvents.push(confirmedEvents[0]);
							}
						}
					} else {
						// Brand new detected output (found)
						const newOutput: OutputRecord = {
							accountId: acc.accountId,
							txid: tx.txid,
							vout: match.outputIndex,
							k: match.k,
							labelIndex: match.labelIndex ?? null,
							blockHeight: blockContext?.height ?? null,
							blockHash: blockContext?.hash ?? null,
							spentInTxid: null,
						};
						this.db.upsertOutput(newOutput);

						const blockTime =
							blockContext?.time ??
							(blockContext?.height != null
								? (this.db.getBlockByHeight(blockContext.height)?.timestamp ?? null)
								: null);

						const foundEvents = this.db.insertEvents([
							{
								accountId: acc.accountId,
								type: "found",
								txid: tx.txid,
								vout: match.outputIndex,
								k: match.k,
								labelIndex: match.labelIndex ?? null,
								blockHeight: blockContext?.height ?? null,
								blockHash: blockContext?.hash ?? null,
								blockTime,
								spentInTxid: null,
								createdAt: new Date().toISOString(),
							},
						]);

						if (foundEvents[0]) {
							generatedEvents.push(foundEvents[0]);
						}
					}
				}
			} catch (err: any) {
				// ELIP-352 alert condition: invalid scalar or curve error
				logger.error(
					`Critical error matching transaction ${tx.txid} for account ${acc.accountId}`,
					err,
				);
			}
		}

		return generatedEvents;
	}

	/**
	 * Match a single transaction against registered accounts using precomputed tweak.
	 */
	async matchTransaction(
		tx: ElementsRpcTx,
		tweakHex: string,
		blockContext?: { height: number; hash: string; time?: number },
		accountsOverride?: DecryptedAccountKey[],
	): Promise<EventRecord[]> {
		const accounts = accountsOverride ?? (await this.getActiveAccounts());
		return this.matchTransactionSync(tx, tweakHex, accounts, blockContext);
	}

	/**
	 * Match all candidate transactions in a block synchronously using provided decrypted keys.
	 */
	matchBlockSync(
		block: ElementsBlock,
		tweaks: TxTweakRecord[],
		accounts: DecryptedAccountKey[],
	): EventRecord[] {
		if (tweaks.length === 0 || accounts.length === 0) return [];

		const tweakMap = new Map<string, string>();
		for (const tw of tweaks) {
			tweakMap.set(tw.txid, tw.tweak);
		}

		const blockContext = {
			height: block.height,
			hash: block.hash,
			time: block.time,
		};

		const events: EventRecord[] = [];

		for (const tx of block.tx) {
			if (typeof tx === "object" && tx !== null) {
				const tweak = tweakMap.get(tx.txid);
				if (tweak) {
					const matched = this.matchTransactionSync(tx, tweak, accounts, blockContext);
					events.push(...matched);
				}
			}
		}

		return events;
	}

	/**
	 * Match all candidate transactions in a block.
	 */
	async matchBlock(block: ElementsBlock, tweaks: TxTweakRecord[]): Promise<EventRecord[]> {
		if (tweaks.length === 0) return [];
		const activeAccounts = await this.getActiveAccounts();
		return this.matchBlockSync(block, tweaks, activeAccounts);
	}

	/**
	 * Match a newly seen mempool transaction.
	 */
	async matchMempoolTx(tx: ElementsRpcTx, tweakHex: string): Promise<EventRecord[]> {
		return this.matchTransaction(tx, tweakHex);
	}
}
