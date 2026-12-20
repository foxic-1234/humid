import type { DatabaseAdapter, EventRecord } from "../db/types";
import type { ElementsBlock, ElementsRpcTx } from "../elements/types";

export class SpendTracker {
	private db: DatabaseAdapter;

	constructor(db: DatabaseAdapter) {
		this.db = db;
	}

	/**
	 * Report spends of tracked outputs by a mempool transaction, as `spent` events without a block.
	 * The outputs stay unspent in the database: the spend's block reports it again, and a spend that
	 * is never mined leaves the output spendable (the wallet lets an unconfirmed spend expire).
	 */
	processMempoolSpends(tx: ElementsRpcTx): EventRecord[] {
		const events: EventRecord[] = [];
		for (const vin of tx.vin ?? []) {
			if (vin.is_coinbase || !vin.txid || vin.vout === undefined) continue;
			for (const out of this.db.findOutputsByOutpoint(vin.txid, vin.vout)) {
				if (out.spentInTxid !== null) continue;
				const [event] = this.db.insertEvents([
					{
						accountId: out.accountId,
						type: "spent",
						txid: out.txid,
						vout: out.vout,
						k: out.k,
						labelIndex: out.labelIndex,
						blockHeight: null,
						blockHash: null,
						blockTime: null,
						spentInTxid: tx.txid,
						createdAt: new Date().toISOString(),
					},
				]);
				if (event) events.push(event);
			}
		}
		return events;
	}

	/**
	 * Process all transaction inputs in a block to detect spends of tracked Silent Payment UTXOs.
	 */
	processBlockSpends(block: ElementsBlock): EventRecord[] {
		const generatedEvents: EventRecord[] = [];

		for (const tx of block.tx) {
			if (typeof tx !== "object" || tx === null || !tx.vin) {
				continue;
			}

			for (const vin of tx.vin) {
				if (vin.is_coinbase || !vin.txid || vin.vout === undefined) {
					continue;
				}

				// Find outputs matching the spent outpoint
				const matchingOutputs = this.db.findOutputsByOutpoint(vin.txid, vin.vout);

				for (const out of matchingOutputs) {
					// Only emit spent event if not already marked spent
					if (out.spentInTxid === null) {
						this.db.markOutputSpent(out.accountId, out.txid, out.vout, tx.txid, block.height);

						const spentEvents = this.db.insertEvents([
							{
								accountId: out.accountId,
								type: "spent",
								txid: out.txid,
								vout: out.vout,
								k: out.k,
								labelIndex: out.labelIndex,
								blockHeight: block.height,
								blockHash: block.hash,
								blockTime: block.time,
								spentInTxid: tx.txid,
								createdAt: new Date().toISOString(),
							},
						]);

						if (spentEvents[0]) {
							generatedEvents.push(spentEvents[0]);
						}
					}
				}
			}
		}

		return generatedEvents;
	}
}
