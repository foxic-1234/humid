import { afterAll, describe, expect, it } from "bun:test";

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { numberToBytesBE } from "@noble/curves/utils.js";
import { ripemd160 } from "@noble/hashes/ripemd160.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import {
	computeInputsHash,
	computeLabelTweak,
	computeOutputTweak,
	computeTxTweak as computeTxTweakJs,
	CURVE_ORDER_Q,
	deriveLabeledSpendPublicKey,
	deriveOneTimePublicKey,
	deriveSharedSecretSender,
	findSmallestOutpoint,
	matchTxForRecipient as matchTxForRecipientJs,
	type SpTransaction,
} from "./index";
import {
	computeTxTweak,
	matchTxForRecipient,
	multiplyPoint,
	pointMultiplierBackend,
	setNativeSecp256k1ForTesting,
} from "./native";

function keyPair() {
	const privateKey = secp256k1.utils.randomSecretKey();
	return { privateKey, publicKey: secp256k1.getPublicKey(privateKey, true) };
}

/** A transaction paying the recipient twice, at k = 0 to label 4 and at k = 1 to the base key. */
function paymentTo(scan: Uint8Array, spend: Uint8Array, bScan: Uint8Array, i: number) {
	const input = keyPair();
	const inTxid = bytesToHex(sha256(new Uint8Array([0xf0, i])));
	const inputHash = computeInputsHash(
		findSmallestOutpoint([{ txid: inTxid, vout: i }]),
		input.publicKey,
	);
	const S = deriveSharedSecretSender(inputHash, input.privateKey, scan);
	const labeled = deriveLabeledSpendPublicKey(spend, computeLabelTweak(bScan, 4));
	const P0 = deriveOneTimePublicKey(labeled, computeOutputTweak(S, 0));
	const P1 = deriveOneTimePublicKey(spend, computeOutputTweak(S, 1));
	const tx: SpTransaction = {
		txid: bytesToHex(sha256(new Uint8Array([0xf1, i]))),
		vin: [
			{
				prevoutScriptPubKey: "0014" + bytesToHex(ripemd160(sha256(input.publicKey))),
				txid: inTxid,
				vout: i,
				witness: [
					"30440220" + "11".repeat(32) + "0220" + "22".repeat(32) + "01",
					bytesToHex(input.publicKey),
				],
			},
		],
		vout: [
			{ outputIndex: 0, scriptPubKey: "5120" + bytesToHex(P1.xOnly) },
			{ outputIndex: 1, scriptPubKey: "5120" + bytesToHex(P0.xOnly) },
		],
	};
	return tx;
}

describe("native curve step", () => {
	afterAll(() => setNativeSecp256k1ForTesting(true));

	it("multiplyPoint equals the JavaScript product", () => {
		expect(pointMultiplierBackend()).toBeString();
		for (let i = 0; i < 16; i++) {
			const point = keyPair().publicKey;
			const scalar = secp256k1.utils.randomSecretKey();
			const expected = secp256k1.Point.fromHex(point)
				.multiply(BigInt("0x" + bytesToHex(scalar)))
				.toRawBytes(true);
			expect(bytesToHex(multiplyPoint(point, scalar))).toBe(bytesToHex(expected));
		}
	});

	it("multiplyPoint refuses a scalar outside [1, n - 1] and a bad point", () => {
		const point = keyPair().publicKey;
		expect(() => multiplyPoint(point, new Uint8Array(32))).toThrow();
		expect(() => multiplyPoint(point, numberToBytesBE(CURVE_ORDER_Q, 32))).toThrow();
		const notOnCurve = new Uint8Array(33);
		notOnCurve[0] = 0x02;
		expect(() => multiplyPoint(notOnCurve, numberToBytesBE(2n, 32))).toThrow();
		expect(() => multiplyPoint(point.slice(1), numberToBytesBE(2n, 32))).toThrow();
	});

	for (const native of [true, false]) {
		it(`computeTxTweak and matchTxForRecipient equal the JavaScript ones (native ${native})`, () => {
			setNativeSecp256k1ForTesting(native);
			for (let i = 0; i < 8; i++) {
				const scan = keyPair();
				const spend = keyPair();
				const tx = paymentTo(scan.publicKey, spend.publicKey, scan.privateKey, i);

				const tweak = computeTxTweak(tx)!;
				expect(bytesToHex(tweak.tweak)).toBe(bytesToHex(computeTxTweakJs(tx)!.tweak));

				const summary = (ms: ReturnType<typeof matchTxForRecipient>) =>
					ms.map((m) => [m.k, m.outputIndex, m.labelIndex, bytesToHex(m.S), m.tk.toString()]);
				const labels = [0, 4];
				const fast = matchTxForRecipient(tx, tweak.tweak, scan.privateKey, spend.publicKey, labels);
				expect(summary(fast)).toEqual(
					summary(matchTxForRecipientJs(tx, tweak.tweak, scan.privateKey, spend.publicKey, labels)),
				);
				expect(fast.map((m) => [m.k, m.outputIndex, m.labelIndex])).toEqual([
					[0, 1, 4],
					[1, 0, undefined],
				]);
				// A bigint key is copied for the library, never the caller's bytes wiped.
				const keyCopy = scan.privateKey.slice();
				matchTxForRecipient(
					tx,
					tweak.tweak,
					BigInt("0x" + bytesToHex(scan.privateKey)),
					spend.publicKey,
				);
				matchTxForRecipient(tx, tweak.tweak, scan.privateKey, spend.publicKey);
				expect(bytesToHex(scan.privateKey)).toBe(bytesToHex(keyCopy));
			}
		});
	}
});
