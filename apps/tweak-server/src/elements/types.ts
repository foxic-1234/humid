/** The parts of elementsd's `getblock <hash> 3` answer the index reads. */

export interface ElementsRpcScriptPubKey {
	hex: string;
	type?: string;
}

export interface ElementsRpcVin {
	/** Set on the coinbase input only, which has no `txid`. */
	coinbase?: string;
	txid?: string;
	vout?: number;
	scriptSig?: { hex?: string };
	txinwitness?: string[];
	is_pegin?: boolean;
	/** Verbosity 3 gives the output each input spends; a peg-in and the coinbase have none. */
	prevout?: { scriptPubKey?: ElementsRpcScriptPubKey };
}

export interface ElementsRpcVout {
	/** Explicit amount in L-BTC units; absent for a confidential output. */
	value?: number;
	asset?: string;
	n: number;
	scriptPubKey: ElementsRpcScriptPubKey;
}

export interface ElementsRpcTx {
	txid: string;
	/** The serialization, in `getrawtransaction <txid> true`'s answer. */
	hex?: string;
	vin: ElementsRpcVin[];
	vout: ElementsRpcVout[];
}

export interface ElementsBlock {
	hash: string;
	height: number;
	time: number;
	previousblockhash?: string;
	tx: ElementsRpcTx[];
}
