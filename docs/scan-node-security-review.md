# Delegated Silent Payments Scan Node — Security Model

- **Document Version**: 1.0.0
- **Target System**: Humid Liquid Silent Payments Infrastructure (ELIP-352 / BIP-352)
- **Scope**: Scan Node Service (`apps/scan-node`), Extension Client (`apps/extension`), Crypto Core (`packages/sp-core`)
- **Note**: In the Humid extension the node is an optional mode, off by default: the wallet scans by itself unless the user picks a scan node and agrees to share the key (see `docs/wallet-scanner-security.md`). The client is in `silent-payments/scanNodeClient.ts`, `scanNodeSync.ts` and `verifyNodeEvent.ts`.

---

## 1. Executive Summary & Threat Model

The Humid delegated scan node protocol enables low-power mobile devices and browser extensions to receive Liquid Silent Payments (ELIP-352) without downloading and scanning every blockchain block locally.

This document describes the security architecture, cryptographic boundaries, storage mechanisms, logging, anti-abuse controls, CORS policy, and privacy guarantees across the entire system.

```mermaid
flowchart TD
    subgraph Client["Untrusted / Client Environment (Extension)"]
        VAULT["Vault: b_spend (Never Leaves)"]
        SCANKEY["b_scan (Ephemerally Used)"]
        UNBLIND["Local LWK Unblinding (Zero-Trust)"]
    end
    subgraph Boundary["Network Boundary (TLS 1.3 / BIP-340 Auth)"]
        CORS["Dynamic Extension CORS (chrome-extension://)"]
        AUTH["Schnorr Signature & Replay Verifier"]
        RATELIMIT["IP & Registration Rate Limiter"]
    end
    subgraph ScanNode["Scan Node Service (Cloud / Server)"]
        KMS["KMS / HSM (Master KEK)"]
        DEK["Envelope Encryption: scan_priv_enc"]
        MEM["Worker Memory (Zeroize on Eviction)"]
        TWEAKS["tx_tweaks Cache"]
        SANLOG["SanitizedLogger (Auto-Redaction)"]
    end

    VAULT -. "Never Transmitted" .-> Boundary
    SCANKEY -- "BIP-340 Schnorr Auth" --> AUTH
    SCANKEY -- "Encrypted via KMS DEK" --> DEK
    AUTH --> RATELIMIT --> MEM
    MEM --> TWEAKS
```

### Threat Actors & Security Assumptions

1. **Malicious Network Observer (MITM)**:
   - Assumed capable of intercepting or tampering with network packets.
   - _Mitigation_: Mandatory TLS 1.3 encryption. BIP-340 Schnorr request signatures prevent unauthorized tampering or replay.
2. **Compromised Scan Node Operator**:
   - Assumed capable of inspecting node databases, memory, and logs.
   - _Mitigation_: The operator _never_ receives $b_{spend}$. Funds cannot be stolen or spent. Furthermore, the node never performs confidential unblinding (ADR-D2): transaction amounts, assets, and blinding factors are never computed or stored on the server.
3. **Malicious Extension / Sybil Attacker**:
   - Assumed capable of generating arbitrary registration requests and queries to overload backfill or matcher queues.
   - _Mitigation_: Rate limiting per IP, 24-hour registration quotas per IP, bounded backfill depth, and authenticated PATCH/DELETE.
4. **Byzantine / Compromised Node injecting Fake Payments**:
   - Assumed capable of sending forged event payloads claiming payments to the user.
   - The node holds $b_{scan}$, so it can build a transaction whose output passes the $P_k$ check without any input keys, and blind any amount to $BK_k$.
   - _Mitigation_: ADR-D3 Zero-Trust Client Verification. The node sends the transaction; the client checks its txid, checks that the explorer lists it in the named block (`/block/{hash}/txids`) or in its mempool (`/mempool/txids`), re-verifies $P_k$ using local $b_{scan}$, and takes confirmation from the explorer. Forged events are rejected and discarded. The explorer is asked about blocks and the mempool, never about the transaction.

---

## 2. Key Storage & Cryptographic Boundaries

### 2.1 Envelope Encryption for Scan Keys

The scan private key $b_{scan}$ is required by the node to compute shared secret points $S = b_{scan} \cdot \text{tweak}$ for all registered users.

- **Storage Format**: Keys are stored in the `accounts` table as `scan_priv_enc` using AES-256-GCM.
- **Key Hierarchy**:
  - **DEK (Data Encryption Key)**: A unique 256-bit AES key generated cryptographically for each individual account.
  - **KEK (Key Encryption Key)**: Master encryption key held in hardware security modules or managed KMS (AWS KMS, GCP KMS, or local AES-256-GCM master key).
  - **Encrypted Envelope**: `dek_id` stores the wrapped DEK payload (`key_id|wrapped_dek`).
- **Cryptographic Separation**: If the database (`scan-node.db`) is leaked or backed up, all scan keys remain ciphertext. Decryption requires access to the authenticated KMS provider.

### 2.2 Memory Lifetime & Strict Zeroization

- In the matcher service (`AccountMatcher`):
  - Decrypted keys are kept in an in-memory cache (`decryptedCache`).
  - Upon account deletion, retention pruning, or shutdown, `evictAccount(accountId)` and `clearKeyCache()` explicitly overwrite memory buffers:
    ```ts
    cached.b_scan.fill(0);
    ```
- In the extension client:
  - `signScanRequest()` (`sp-core/src/scanAuth.ts`, called from `scanNodeClient.ts`) signs with the account's `b_scan` bytes as resolved for the request; no hex copy of the key is made.
  - `verifyAndUnblindEvent()` (`verifyNodeEvent.ts`) zeroizes the $bk_k$ bytes right after unblinding.
  - `sendTransfer` zeroizes every derived input key and one-time spending key in a `finally` block after signing.

### 2.3 Strict Zero-Unblinding Policy (ADR-D2)

- **Design Principle**: Although possessing $b_{scan}$ technically permits computing $bk_k = \text{taggedHash}(\text{"LiquidSilentPayments/Blind"}, \text{serP}(S) \parallel \text{ser32}(k))$, the scan node **never** derives $bk_k$, never decrypts confidential amounts or asset IDs, and never stores financial balances.
- **Surveillance Resistance**: The server database records only candidate `txid:vout` identifiers. A compromised database or subpoenas expose zero financial balances or asset holdings.
- **Local Client Execution**: The wallet client re-computes $S$ and performs confidential transaction unblinding locally via LWK WebAssembly.

---

## 3. Logging & Data Redaction

### 3.1 Sanitized Logger

All logging in `apps/scan-node` passes through `SanitizedLogger` (`apps/scan-node/src/logger/sanitizedLogger.ts`).

- **Recursive Redaction**: Deep object traversal automatically redacts any property matching sensitive patterns:
  - Key patterns: `scanPriv`, `scan_priv`, `privateKey`, `spendingPrivateKey`, `dek`, `kek`, `secret`, `masterKey`, `keyHex`, `sig`.
  - Replaced with: `"[REDACTED_KEY]"` or `"[REDACTED_SECRET]"`.
- **Header Redaction**:
  - Sensitive HTTP headers (`X-SP-Sig`, `Authorization`, `Cookie`) are stripped before logging.
- **Error Stack Trace Protection**: Error objects are sanitized to prevent private key hex strings from appearing in exception messages or stack traces.

---

## 4. Authentication & Replay Protection

### 4.1 BIP-340 Schnorr Authentication Protocol

All state-modifying or authenticated account endpoints (`PUT /v1/accounts/:id`, `PATCH /v1/accounts/:id`, `DELETE /v1/accounts/:id`, `GET /v1/accounts/:id/events`, `GET /v1/accounts/:id/status`) enforce BIP-340 Schnorr signatures:

$$\text{digest} = \text{taggedHash}(\text{"LiquidSilentPayments/Auth"}, \text{method} \parallel \text{path} \parallel \text{bodyHash} \parallel \text{timestamp} \parallel \text{nonce})$$

- **Authentication Headers**:
  - `X-SP-Timestamp`: Current UTC epoch in seconds.
  - `X-SP-Nonce`: Random 16-byte (32-character hex) unique nonce.
  - `X-SP-Sig`: 64-byte BIP-340 Schnorr signature produced by $b_{scan}$.
- **Body Hash Binding**:
  - Non-empty body: $\text{sha256}(\text{utf8}(\text{body}))$.
  - Empty body (`GET`, `DELETE`): $\text{sha256}(\text{""})$.
- **Deterministic Account Binding (ADR-D4)**:
  - Account identifier in URL path MUST match:
    $$\text{account\_id} = \text{sha256}(\text{network} \parallel \text{scan\_pubkey})$$
  - The node validates that the signature verifies against the public key $B_{scan} = b_{scan} \cdot G$ corresponding to `account_id`.

### 4.2 Replay Protection & Drift Window

- **Timestamp Window**: Requests outside $\pm 300$ seconds of the node's system clock are rejected with HTTP 401 (`EXPIRED_TIMESTAMP`).
- **Nonce Cache (`ReplayCache`)**:
  - In-memory sliding window cache tracking seen nonces with 600-second TTL.
  - Replayed nonces within the TTL are rejected with HTTP 401 (`REPLAYED_NONCE`).
- **Idempotency**: Successful replay rejection prevents replay attacks from triggering duplicate backfill operations or state alterations.

---

## 5. Denial-of-Service & Abuse Prevention

### 5.1 Rate Limiting Architecture

Implemented in `RateLimiter` (`apps/scan-node/src/auth/rateLimiter.ts`):

1. **Public Read Operations** (`GET /v1/info`, `GET /v1/tweaks`):
   - 120 requests/minute per client IP.
2. **Authenticated Account Reads** (`GET /v1/accounts/:id/events`, `GET /v1/accounts/:id/status`):
   - 120 requests/minute per IP, 60 requests/minute per account.
3. **State Modifications** (`PUT`, `PATCH`, `DELETE`):
   - 10 requests/minute per client IP.
4. **Registration Quotas**:
   - Maximum 10 account registrations per client IP per 24 hours. Prevents sybil attacks exhausting database storage and matcher memory.

### 5.2 Backfill Abuse Protection

- **Birthday Height Validation**:
  - Registration payloads must supply a non-negative integer `birthdayHeight`.
  - `birthdayHeight` cannot exceed the current tip height.
  - Backfill queues are prioritized by range size: accounts with recent birthdays are served first, preventing deep historical scans from starving new users.
- **Resource Retention Policy**:
  - Accounts with no API activity for longer than `retentionMonths` (default 6 months) are automatically purged by `RetentionWorker` alongside their event and output records.

---

## 6. CORS & Network Security

### 6.1 Browser Extension Origin Handling

Because the Humid wallet runs as a Chromium/Firefox extension, requests originate from extension-specific schemes:

- `chrome-extension://<extension_id>`
- `moz-extension://<extension_id>`

**CORS Implementation**:

- Preflight `OPTIONS` requests return HTTP 204 with allowed headers:
  - `Access-Control-Allow-Methods`: `GET, PUT, PATCH, DELETE, OPTIONS`
  - `Access-Control-Allow-Headers`: `Content-Type, X-SP-Timestamp, X-SP-Nonce, X-SP-Sig`
- Origin Reflection:
  - If the `Origin` header matches `chrome-extension://*`, `moz-extension://*`, `http://`, or `https://`, the node reflects that origin in `Access-Control-Allow-Origin` and adds `Vary: Origin`.
  - Non-credentialed public endpoints fallback to `*`.

### 6.2 Transport Security Requirements

- Scan node endpoints MUST be deployed behind TLS 1.3 reverse proxies (e.g. Cloudflare, NGINX, or AWS ALB).
- Strict Transport Security (`HSTS: max-age=63072000; includeSubDomains; preload`) is enforced at the load balancer.

---

## 7. Privacy Policy & Disclosures

### 7.1 What the Node Operator Can Observe

1. **Client IP Address**: Observed on every HTTP request (Tor / SOCKS5 support would mitigate this; not implemented).
2. **Public Keys**: $B_{scan}$ and $B_{spend}$ (associated with the wallet's silent payment address).
3. **Candidate Transaction Graph**: Candidate transaction IDs and output indices ($P_k$) matching the recipient.

### 7.2 What the Node Operator CANNOT Observe

1. **Spend Private Key $b_{spend}$**: Never sent to the scan node; funds cannot be stolen or spent.
2. **Mnemonic Seed Phrase**: Stored exclusively in the extension's encrypted vault.
3. **Transaction Values & Asset Types — by policy, not by cryptography**: the node holds `b_scan`, so it _could_ compute $S$ and the blinding key $bk_k$ and unblind every output it reports. The implementation does not unblind or store values; trusting a node means trusting that it runs this code.
4. **Non-Silent Payment Transactions**: Regular Liquid addresses (Blech32 confidential addresses) are scanned via standard Esplora and never touch the scan node.

---

## 8. Threats and Controls

| Category     | Threat                                                                           | Control                                                                                                                                                                                                                                             |
| ------------ | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CORS         | Generic `*` CORS policy could fail in strict extension contexts with credentials | Dynamic origin reflection for `chrome-extension://*` and `moz-extension://*` with `Vary: Origin` in `server.ts`.                                                                                                                                    |
| Anti-Abuse   | Unrestricted registration could allow Sybil DoS on backfill workers              | 10 registrations/IP/24h quota in `rateLimiter.ts`, enforced on `PUT /v1/accounts/:id`.                                                                                                                                                              |
| Key Security | Scan key memory buffers lingering in the garbage collector                       | Explicit `fill(0)` zeroization on eviction in `matcher.ts` and `zeroizeBuffer` in the client's `verifyNodeEvent.ts`.                                                                                                                                |
| Zero-Trust   | Byzantine scan node injecting fake payment events                                | Transaction sent by the node, its txid checked and its block or mempool listing confirmed by the explorer without naming it, then $P_k$ re-verified with local $b_{scan}$ (ADR-D3). The $P_k$ check alone is not enough: the node holds $b_{scan}$. |
| Logging      | Sensitive credentials or auth signatures leaking to logs                         | `SanitizedLogger` recursive redaction filters all keys, secrets, and auth headers (`sanitizedLogger.test.ts`).                                                                                                                                      |
| Privacy      | Users unaware of IP and transaction graph visibility to node operator            | Humid's node is the default, with a note in the network settings on what it learns; any other node needs explicit consent (`consentedScanNodeUrl`).                                                                                                 |
