import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

/**
 * Zeroize memory buffer to prevent sensitive key material from lingering.
 */
export function zeroize(buffer: Uint8Array): void {
	buffer.fill(0);
}

export interface KmsProvider {
	wrapKey(dek: Uint8Array): Promise<{ encryptedDek: string; dekId: string }>;
	unwrapKey(encryptedDek: string, dekId: string): Promise<Uint8Array>;
}

export interface LocalKmsProviderOptions {
	allowEphemeral?: boolean;
}

/**
 * Local KMS provider using an AES-256 master Key Encryption Key (KEK).
 */
export class LocalKmsProvider implements KmsProvider {
	private masterKek: Uint8Array;

	constructor(masterKekHex?: string, options?: LocalKmsProviderOptions) {
		if (masterKekHex) {
			if (!/^[0-9a-f]{64}$/i.test(masterKekHex)) {
				throw new Error("Master KEK must be exactly 32 bytes (64 hex characters)");
			}
			this.masterKek = hexToBytes(masterKekHex);
			if (this.masterKek.length !== 32) {
				throw new Error("Master KEK must be exactly 32 bytes (64 hex characters)");
			}
		} else {
			if (!options?.allowEphemeral) {
				throw new Error(
					"Master KEK is required; refusing to start with an ephemeral KEK without allowEphemeral: true",
				);
			}
			// Generate random master KEK only if explicitly allowed (e.g. for testing)
			this.masterKek = new Uint8Array(randomBytes(32));
		}
	}

	async wrapKey(dek: Uint8Array): Promise<{ encryptedDek: string; dekId: string }> {
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", this.masterKek, iv);
		const encrypted = Buffer.concat([cipher.update(dek), cipher.final()]);
		const authTag = cipher.getAuthTag();

		// Packed payload: iv (12) + authTag (16) + encrypted (32) = 60 bytes
		const packed = Buffer.concat([iv, authTag, encrypted]);
		const dekId = `local-kms-${Date.now()}-${randomBytes(4).toString("hex")}`;

		return {
			encryptedDek: packed.toString("hex"),
			dekId,
		};
	}

	async unwrapKey(encryptedDekHex: string, _dekId: string): Promise<Uint8Array> {
		const packed = Buffer.from(encryptedDekHex, "hex");
		if (packed.length < 28) {
			throw new Error("Invalid encrypted DEK length");
		}

		const iv = packed.subarray(0, 12);
		const authTag = packed.subarray(12, 28);
		const ciphertext = packed.subarray(28);

		const decipher = createDecipheriv("aes-256-gcm", this.masterKek, iv);
		decipher.setAuthTag(authTag);

		const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
		return new Uint8Array(decrypted);
	}
}

/**
 * Encrypt scan private key b_scan using envelope encryption:
 * 1. Generate unique 32-byte DEK
 * 2. Encrypt scanPriv with DEK via AES-256-GCM (with optional AAD, e.g. accountId)
 * 3. Wrap DEK with KMS provider
 * 4. Zeroize plaintext DEK buffer
 */
export async function encryptScanPriv(
	scanPrivHex: string,
	kms: KmsProvider,
	associatedData?: Uint8Array | string,
): Promise<{ scanPrivEnc: string; dekId: string; wrappedDek: string }> {
	const dek = new Uint8Array(randomBytes(32));
	const iv = randomBytes(12);

	try {
		const scanPrivBytes = hexToBytes(scanPrivHex);
		const cipher = createCipheriv("aes-256-gcm", dek, iv);
		if (associatedData !== undefined) {
			const aad =
				typeof associatedData === "string"
					? Buffer.from(associatedData, "utf8")
					: Buffer.from(associatedData);
			cipher.setAAD(aad);
		}
		const encrypted = Buffer.concat([cipher.update(scanPrivBytes), cipher.final()]);
		const authTag = cipher.getAuthTag();

		// Packed scanPrivEnc: iv (12) + authTag (16) + ciphertext (32) = 60 bytes
		const scanPrivEncBuffer = Buffer.concat([iv, authTag, encrypted]);
		const scanPrivEnc = scanPrivEncBuffer.toString("hex");

		const { encryptedDek, dekId } = await kms.wrapKey(dek);

		return {
			scanPrivEnc,
			dekId,
			wrappedDek: encryptedDek,
		};
	} finally {
		zeroize(dek);
	}
}

/**
 * Decrypt scan private key b_scan using envelope encryption:
 * 1. Unwrap DEK using KMS provider
 * 2. Decrypt scanPrivEnc via AES-256-GCM (verifying AAD if provided)
 * 3. Zeroize DEK buffer
 */
export async function decryptScanPriv(
	scanPrivEncHex: string,
	wrappedDekHex: string,
	dekId: string,
	kms: KmsProvider,
	associatedData?: Uint8Array | string,
): Promise<string> {
	const dek = await kms.unwrapKey(wrappedDekHex, dekId);

	try {
		const packed = Buffer.from(scanPrivEncHex, "hex");
		if (packed.length < 28) {
			throw new Error("Invalid encrypted scanPriv length");
		}

		const iv = packed.subarray(0, 12);
		const authTag = packed.subarray(12, 28);
		const ciphertext = packed.subarray(28);

		const decipher = createDecipheriv("aes-256-gcm", dek, iv);
		decipher.setAuthTag(authTag);
		if (associatedData !== undefined) {
			const aadBuffer =
				typeof associatedData === "string"
					? Buffer.from(associatedData, "utf8")
					: Buffer.from(associatedData);
			decipher.setAAD(aadBuffer);
		}

		const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
		return bytesToHex(new Uint8Array(decrypted));
	} finally {
		zeroize(dek);
	}
}

/**
 * High-level helper: Encrypt scan private key with composite dekId string and accountId AAD.
 */
export async function encryptAccountScanPriv(
	scanPriv: Uint8Array | string,
	kms: KmsProvider,
	accountId?: string,
): Promise<{ scanPrivEnc: string; compositeDekId: string }> {
	const scanPrivHex = typeof scanPriv === "string" ? scanPriv : bytesToHex(scanPriv);
	const { scanPrivEnc, dekId, wrappedDek } = await encryptScanPriv(scanPrivHex, kms, accountId);
	return {
		scanPrivEnc,
		compositeDekId: `${dekId}|${wrappedDek}`,
	};
}

/**
 * High-level helper: Decrypt scan private key from composite dekId string with accountId AAD.
 */
export async function decryptAccountScanPriv(
	scanPrivEnc: string,
	compositeDekId: string,
	kms: KmsProvider,
	accountId?: string,
): Promise<Uint8Array> {
	const delimiterIndex = compositeDekId.indexOf("|");
	if (delimiterIndex === -1) {
		throw new Error("Invalid compositeDekId format: expected 'dekId|wrappedDek'");
	}
	const dekId = compositeDekId.slice(0, delimiterIndex);
	const wrappedDek = compositeDekId.slice(delimiterIndex + 1);

	const hex = await decryptScanPriv(scanPrivEnc, wrappedDek, dekId, kms, accountId);
	return hexToBytes(hex);
}
