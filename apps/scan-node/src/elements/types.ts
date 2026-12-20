/**
 * Types representing Elements / Liquid RPC responses and blocks.
 */

export interface ElementsRpcVin {
	txid: string;
	vout: number;
	scriptSig?: {
		asm?: string;
		hex?: string;
	};
	txinwitness?: string[];
	sequence?: number;
	/** Set by elementsd on the coinbase input only, which has no `txid`. */
	coinbase?: string;
	is_coinbase?: boolean;
	is_pegin?: boolean;
	prevout?: {
		value?: number;
		asset?: string;
		scriptPubKey?: {
			asm?: string;
			hex?: string;
			type?: string;
			address?: string;
		};
	};
}

export interface ElementsRpcVout {
	value?: number;
	valueCommitment?: string;
	asset?: string;
	assetCommitment?: string;
	n: number;
	scriptPubKey: {
		asm?: string;
		hex: string;
		type?: string;
		address?: string;
	};
}

export interface ElementsRpcTx {
	txid: string;
	hash?: string;
	size?: number;
	vsize?: number;
	weight?: number;
	version: number;
	locktime: number;
	vin: ElementsRpcVin[];
	vout: ElementsRpcVout[];
	hex?: string;
	/** Set by getrawtransaction once the transaction is in a block. */
	blockhash?: string;
}

export interface ElementsBlock {
	hash: string;
	confirmations: number;
	size: number;
	strippedsize?: number;
	weight?: number;
	height: number;
	version: number;
	versionHex?: string;
	merkleroot: string;
	tx: (string | ElementsRpcTx)[];
	time: number;
	mediantime?: number;
	nonce?: number;
	bits?: string;
	difficulty?: number;
	chainwork?: string;
	previousblockhash?: string;
	nextblockhash?: string;
}
