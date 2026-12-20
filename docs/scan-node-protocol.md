# Delegated Silent Payments Scan Node Protocol (ELIP-352)

- **Version**: 1.0.0
- **Status**: Draft. Describes the protocol as implemented in `apps/scan-node` and by the extension's scan node mode (proof of concept).
- **Note**: In the Humid extension the node is an optional mode, off by default: the wallet scans by itself unless the user picks a scan node and agrees to share the key (see `docs/wallet-scanner-security.md`). The client is in `silent-payments/scanNodeClient.ts`, `scanNodeSync.ts` and `verifyNodeEvent.ts`.
- **Scope**: Liquid Network Silent Payments (`lqsp` / `tlqsp`), ELIP-352, BIP-352
- **Target Systems**: Humid wallet (`apps/extension/src/core/chains/liquid/silent-payments`), scan node (`apps/scan-node`), shared crypto (`packages/sp-core`)

---

## 1. Overview & Architecture Decision Records (ADRs)

The wallet hands its scan key `b_scan` to a scan node it trusts. The node watches the chain, finds outputs that pay the wallet, and returns them as events. The wallet re-verifies every event locally, unblinds amounts and assets itself, and keeps the spend key `b_spend` to itself.

```mermaid
flowchart LR
    subgraph Client["Humid wallet"]
        KEY["b_scan, b_spend (secure vault)"]
        SYNC["scanNodeSync.ts / scanNodeClient.ts"]
        VERIFY["verifyNodeEvent.ts: P_k re-check + LWK unblinding"]
    end
    subgraph ScanNode["Scan node (/v1)"]
        AUTH["BIP-340 request auth"]
        INGEST["Chain ingest (elementsd JSON-RPC)"]
        TWEAK["tx_tweaks"]
        MATCHER["Matcher + backfill (keys decrypted in memory)"]
        EVENTS["Events (SQLite)"]
    end
    SYNC -- "PUT /accounts/{id} (b_scan)" --> AUTH
    AUTH --> MATCHER
    INGEST --> TWEAK --> MATCHER --> EVENTS
    SYNC -- "GET /events?since=seq (signed)" --> AUTH
    AUTH --> EVENTS
    EVENTS -- "txid:vout + prevTxHexes" --> VERIFY
```

### Architecture Decision Records

#### ADR-D1: No default node, consent for each one

- **Decision**: The wallet ships without a scan node and scans by itself. A user may enter a node in the chain settings; it receives `b_scan` only after the user explicitly allows it. The consent is stored next to the URL (`consentedScanNodeUrl`) and covers only that URL; a changed URL needs new consent.
- **Rationale**: Handing over `b_scan` lets the node see which transactions pay the wallet, for good: the key cannot be revoked. Receiving works without a node, only slower over a long history, so the trade is the user's to make.

#### ADR-D2: No server-side unblinding

- **Decision**: The node does not unblind outputs and does not store amounts, asset IDs or blinding factors.
- **Rationale**: With `b_scan` the node _could_ derive $bk_k = \text{taggedHash}(\text{"LiquidSilentPayments/Blind"}, \text{serP}(S) \parallel \text{ser32}(k))$ and unblind. Not doing it keeps balances out of the node's database: a leak exposes candidate `txid:vout` outputs, not amounts. The wallet recomputes $S$ and unblinds locally with LWK.

#### ADR-D3: Zero-trust client verification

- **Decision**: The wallet re-verifies every event before it changes its state:
  - `found` / `confirmed`: the event is only a hint `txid:vout`. The transaction comes with the event (`txHex`); its computed txid must be `txid`. The explorer must list it, asked without naming it: for an event with a block, `/block-height/{height}` must give the event's `blockHash` and `/block/{hash}/txids` must hold the txid; for one without, `/mempool/txids` must. Confirmation, height and block time come from those answers, not from the event. The wallet takes prevouts from `prevTxHexes` (each accepted only if its computed txid equals the input's txid), fetches any missing prevouts from the explorer (only for an older node: with `eventTxs`, an event missing one is discarded), recomputes the tweak and checks that $P_k$ at `vout` belongs to it. A transaction the explorer does not list where the event says, or one that fails the check, is discarded and logged as a node violation (a block the explorer may not have yet is asked about again for an hour); a real mempool payment the explorer has not seen yet is delivered again as `confirmed` once mined. An event without `txHex` is discarded when the page says `eventTxs`; only from an older node is it checked by txid instead: `/tx/{txid}/hex` and `/tx/{txid}/status`.
  - `spent`: the spending transaction comes with the event (`spentInTxHex`); its computed txid must be `spentInTxid`, it must spend `txid:vout`, and the explorer must list it as above. The fee comes from its explicit fee output. Without `spentInTxHex`, the event is discarded when the page says `eventTxs`; from an older node, the explorer's `/tx/{txid}/outspend/{vout}` decides.
  - `reorged`: the event does not say whether the funding or the spending block left the chain, so the wallet checks both against its own record, without naming the transaction: a confirmed output stays confirmed only if `/block-height/{height}` and `/block/{hash}/txids` still put its transaction at the recorded height (a record without a height is reverted only if `/mempool/txids` lists the transaction again); a spend stays only if its transaction is still in the recorded block or in `/mempool/txids`. What the explorer no longer shows is rolled back; an event that changes nothing leaves the record as it is.
  - `dropped`: an output recorded as mined is never dropped (the event is discarded as a violation). Otherwise the wallet forgets the output only if `/mempool/txids` no longer lists its transaction; if it does, the event is discarded as a violation.
  - No usable explorer answer (network error, non-2xx, malformed body) is a transient failure: sync stops without advancing the cursor and retries later.
- **Rationale**: The node holds $b_{scan}$, so it can build a transaction that passes the $P_k$ check without any input keys; the $P_k$ check alone proves nothing. The explorer proves the transaction is real. A compromised node can neither inject outputs nor make the wallet drop real ones. `/tx/{txid}/status` cannot prove existence: Esplora answers it with `{"confirmed":false}` even for an unknown txid.

#### ADR-D4: Deterministic account identifier

- **Decision**: $\text{account\_id} = \text{sha256}(\text{network} \parallel \text{scan\_pubkey})$, where `network` is the UTF-8 string (`"liquid-mainnet"`, `"liquid-testnet"` or `"liquid-regtest"`) and `scan_pubkey` is the 33-byte compressed $B_{scan}$.
- **Rationale**: A wallet restored from its seed derives the same `account_id` without any server-side lookup.

#### ADR-D5: BIP-340 Schnorr authentication with `b_scan`

- **Decision**: Every request to `/v1/accounts/{account_id}[/…]` carries a BIP-340 signature by `b_scan` over a domain-separated digest (section 3).
- **Rationale**: No passwords or tokens. The signing tag `LiquidSilentPayments/Auth` separates authentication signatures from every other use of `b_scan`.

#### ADR-D6: Pull-only transport

- **Decision**: The wallet polls `GET /events?since=<seq>` during portfolio sync (startup, unlock, periodic refresh). There is no push channel.
- **Rationale**: Manifest V3 service workers are stopped after ~30 seconds of inactivity, so a long-lived connection cannot be relied on.

#### ADR-D7: Shared cryptographic core (`packages/sp-core`)

- **Decision**: ELIP-352 / BIP-352 routines (outpoint serialization, input aggregation, tweak calculation, output matching, raw transaction parsing) live in `@humid/sp-core`, used by both node and wallet.
- **Rationale**: One implementation and one set of test vectors for both sides.

#### ADR-D8: Envelope encryption for stored scan keys

- **Decision**: `b_scan` is stored encrypted under a per-account data key (DEK). The DEK is wrapped by a key-encryption key derived from `KMS_LOCAL_MASTER_KEY`, and the account ID is bound as associated data. The node refuses to start without the master key.
- **Rationale**: A database copy alone does not reveal scan keys. Keys are decrypted only in memory, in the matcher and backfill workers.

---

## 2. Cryptographic Protocol & Constants

### Curve & Domain Separator Tags

- Elliptic curve: `secp256k1` with order $q = \text{0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141}$.
- Blinding key tag (ELIP-352): `"LiquidSilentPayments/Blind"` (26 bytes ASCII).
- Request authentication tag: `"LiquidSilentPayments/Auth"`.
- Shared secret tag (BIP-352): `"BIP0352/SharedSecret"`.
- Inputs hash tag (BIP-352): `"BIP0352/Inputs"`.
- Label tag (BIP-352): `"BIP0352/Label"`.

### Core Equations

1. **Aggregated input public key**:
   $$A = \sum_{i \in \text{eligible}} A_i$$
   _(Peg-in inputs are excluded from $A$ but take part in choosing $\text{outpoint}_L$. A transaction with an input spending a SegWit v2+ output is skipped.)_
2. **Smallest outpoint $\text{outpoint}_L$**: 32 bytes txid (internal byte order) $\parallel$ 4 bytes little-endian $\text{vout}$, with Elements flags cleared: $\text{vout} = \text{vout} \ \& \ \text{0x3FFFFFFF}$.
3. **Inputs hash**:
   $$\text{input\_hash} = \text{taggedHash}(\text{"BIP0352/Inputs"}, \text{outpoint}_L \parallel A)$$
4. **Transaction tweak** (once per transaction, stored by the node):
   $$\text{tweak} = \text{input\_hash} \cdot A$$
5. **Recipient shared secret**:
   $$S = b_{scan} \cdot \text{tweak}$$
6. **Output tweak for index $k$ ($0 \le k < K_{max} = 2323$)**:
   $$t_k = \text{int}(\text{taggedHash}(\text{"BIP0352/SharedSecret"}, \text{serP}(S) \parallel \text{ser32}(k)))$$
   _(If $t_k = 0$ or $t_k \ge q$, scanning fails.)_
7. **One-time Taproot public key**:
   $$P_k = B_{spend} + t_k \cdot G \quad (\text{with label } m: \ B_{spend} + \ell_m \cdot G + t_k \cdot G)$$
8. **Blinding key**:
   $$bk_k = \text{int}(\text{taggedHash}(\text{"LiquidSilentPayments/Blind"}, \text{serP}(S) \parallel \text{ser32}(k)))$$
   _($bk_k = 0$ or $bk_k \ge q$ is a hard failure.)_

---

## 3. Authentication

Requests to `/v1/accounts/{account_id}[/status|/events]` carry three headers:

| Header           | Type   | Description                                                  |
| ---------------- | ------ | ------------------------------------------------------------ |
| `X-SP-Timestamp` | String | UNIX timestamp in integer seconds (e.g. `"1791201600"`).     |
| `X-SP-Nonce`     | String | Random hex string, 16 to 32 bytes (32 to 64 hex characters). |
| `X-SP-Sig`       | String | 64-byte BIP-340 Schnorr signature, 128 hex characters.       |

### Canonical Signing Message

`X-SP-Sig` is a BIP-340 signature by `b_scan` over:

$$\text{digest} = \text{taggedHash}(\text{"LiquidSilentPayments/Auth"}, \ M \parallel \text{"\textbackslash n"} \parallel P \parallel \text{"\textbackslash n"} \parallel Q \parallel \text{"\textbackslash n"} \parallel B_{hash} \parallel \text{"\textbackslash n"} \parallel T \parallel \text{"\textbackslash n"} \parallel N \parallel \text{"\textbackslash n"} \parallel W)$$

Where:

- $M$: uppercase HTTP method.
- $P$: request path without the query string (e.g. `"/v1/accounts/6b86b2…/events"`).
- $Q$: the query string including the leading `?` (e.g. `"?since=10&limit=100"`), or empty.
- $B_{hash}$: lowercase hex SHA-256 of the raw request body; for an empty body `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`.
- $T$: the exact `X-SP-Timestamp` string.
- $N$: the `X-SP-Nonce` string, lowercased.
- $W$: the network the node serves (`"liquid-mainnet"`, `"liquid-testnet"` or `"liquid-regtest"`). A signature for one network does not verify on another.

### Server-Side Verification

1. All three headers present, else `401 MISSING_AUTH_HEADERS`.
2. $|T - \text{now}| \le 300$ seconds (configurable), else `401 EXPIRED_TIMESTAMP`.
3. Nonce is 32–64 hex characters, else `400 INVALID_PAYLOAD`.
4. `(account_id, nonce)` not seen within the replay window (600 s), else `401 REPLAYED_NONCE`.
5. Signature verifies against the x-only `scan_pubkey`, else `401 INVALID_SIGNATURE`.
6. Only then is the nonce recorded.

For `PUT` (registration) the server first checks that `account_id` matches the submitted key, then verifies the signature against that key.

---

## 4. API Endpoints (`/v1`)

Request bodies are limited to 16 KB (`413 PAYLOAD_TOO_LARGE`).

### 4.1. Register Account (Idempotent)

`PUT /v1/accounts/{account_id}`

#### Request Body

```json
{
	"network": "liquid-testnet",
	"scanPriv": "1111111111111111111111111111111111111111111111111111111111111111",
	"spendPub": "022222222222222222222222222222222222222222222222222222222222222222",
	"labelIndices": [0],
	"birthdayHeight": 2600000
}
```

#### Fields

- `network`: the network the node serves.
- `scanPriv`: 64-hex scalar in $[1, q-1]$. The node checks $\text{account\_id} = \text{sha256}(\text{network} \parallel \text{scanPriv} \cdot G)$ (`400 INVALID_ACCOUNT_ID`) and key validity (`400 INVALID_KEY`).
- `spendPub`: 66-hex compressed $B_{spend}$.
- `labelIndices`: up to 100 BIP-352 label indices in $[0, 2^{31}-1]$. Humid registers `0`, its change label, and every label $m \ge 1$ the user created.
- `birthdayHeight` (optional): first block to scan. Must lie between the network's minimum and the current tip (`400 INVALID_BIRTHDAY`). The minimum is the node's scanning floor (`3400000` on mainnet, `2500000` on testnet, `0` on regtest), or the node's start height if higher. ELIP-352 defines no activation height: the floor is this PoC's policy, bounding how far back one account can make the node backfill. A payment received below it is not found; an operator who needs older history lowers `ELIP352_ACTIVATION` in `accounts/validation.ts`. If omitted, scanning starts at the current tip, which suits a new wallet but misses an imported wallet's history.

Registering an existing account again only ever lowers its birthday (and re-opens backfill from there).

#### Response: `201 Created` (new) / `200 OK` (existing)

```json
{
	"accountId": "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
	"network": "liquid-testnet",
	"state": "backfilling",
	"birthdayHeight": 2600000,
	"liveHeight": 2651234,
	"backfillHeight": 2600000,
	"createdAt": "2026-10-05T12:00:00.000Z"
}
```

`state` is `backfilling` while `backfillHeight` is below the tip, `live` otherwise.

### 4.2. Update Account

`PATCH /v1/accounts/{account_id}`

```json
{
	"labelIndices": [0],
	"birthdayHeight": 2550000
}
```

- `labelIndices` replaces the account's whole list. It does not reopen backfill: Humid registers a new label before showing its address, so nothing paid it earlier. Humid sends the node's current list (from `GET /status`) plus the new label.
- `birthdayHeight` follows the same bounds as at registration. A birthday below `backfillHeight` resets `backfillHeight` to it, so the node scans that range again. Humid's "Rescan" uses this.
- Response `200 OK`: `accountId`, `state`, `labelIndices`, `birthdayHeight`, `backfillHeight`, `liveHeight`.

### 4.3. Events (Cursor-Based Feed)

`GET /v1/accounts/{account_id}/events?since=<seq>&limit=<limit>`

- `since` (default `0`): returns events with `seq > since`.
- `limit` (default `100`, capped at `500`). Invalid values: `400 INVALID_QUERY_PARAM`.

#### Response: `200 OK`

```json
{
	"events": [
		{
			"seq": 1042,
			"type": "found",
			"txid": "e67276359556fa39f50e82c5b7cb8de9fa6364bfd42f53d2bfd48419ad2a71bf",
			"vout": 0,
			"k": 0,
			"labelIndex": null,
			"blockHeight": 2651200,
			"blockHash": "1a2b3c4d…",
			"blockTime": 1791201000,
			"spentInTxid": null,
			"prevTxHexes": ["02000000000101…"],
			"txHex": "02000000000101…"
		}
	],
	"nextSeq": 1042,
	"hasMore": false,
	"eventTxs": true
}
```

- `nextSeq` is the `seq` of the last returned event (or `since` if none). `hasMore` is `true` when the page is full.
- `txHex` (the transaction, from elementsd) and `prevTxHexes` (its parents) come with `found` and `confirmed` events; `spentInTxHex` (the spending transaction) comes with `spent`. The wallet then never asks the explorer for a transaction by txid (ADR-D3). The node stores none of them: it reads them from elementsd (`txindex`) when it serves the event. `eventTxs: true` says so: an event without its transaction then names one elementsd does not know (a mempool transaction since evicted, a block since replaced), and the wallet discards it rather than ask the explorer for it. If elementsd does not answer, the node serves no page (`503 NODE_UNAVAILABLE`) and the wallet asks again later.

#### Event Types

- `found`: an output paying the account was found in a block.
- `confirmed`: an output's block is confirmed.
- `spent`: the output was spent (`spentInTxid` set when known).
- `reorged`: the block containing the output, or its spend, was reorganized out (`spentInTxid` set to the reorganized-out spend when known).
- `dropped`: an output reported from the mempool left it without being mined (evicted, expired or replaced). The node deletes it; it is reported again as `found` if the transaction is re-broadcast.

The node also matches mempool transactions: such a payment arrives as `found` with no block height, then as `confirmed` once mined. A mempool transaction that spends an output arrives as `spent` with no block height, and again with its block once mined; one never mined is not reported (the wallet lets the unconfirmed spend expire after two hours).

The wallet advances its cursor past an event once it has processed it. A permanently invalid event is discarded and the cursor moves on; a temporary failure (e.g. the explorer is unreachable) stops processing without moving the cursor, so the event is retried on the next sync.

### 4.4. Account Status

`GET /v1/accounts/{account_id}/status`

```json
{
	"accountId": "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
	"state": "live",
	"tipHeight": 2651234,
	"liveHeight": 2651234,
	"backfillHeight": 2651234,
	"birthdayHeight": 2600000,
	"labelIndices": [0, 1],
	"totalEvents": 42
}
```

`404 ACCOUNT_NOT_FOUND` tells the wallet to register. `totalEvents` counts at most 1000. `labelIndices` is the list the node scans for: a PATCH replaces it, so the wallet reads it before adding a label and keeps every index already there.

### 4.5. Delete Account

`DELETE /v1/accounts/{account_id}`

Deletes the account, its encrypted scan key, events and tracked outputs.

```json
{
	"accountId": "6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b",
	"deleted": true
}
```

### 4.6. Node Information

`GET /v1/info` (no authentication)

```json
{
	"version": "1.0.0",
	"network": "liquid-testnet",
	"startHeight": 2500000,
	"tipHeight": 2651234,
	"tipHash": "85ef22944b5a26c483b8b60f1b40285a867a55df985836a048eaadcc3ff63ea6",
	"syncState": "synced"
}
```

`syncState` is one of `idle`, `syncing`, `synced`, `error`. `startHeight` is the lowest `birthdayHeight` the node accepts: a wallet with an older account registers from there and tells the user which blocks were not searched.

---

## 5. Errors

```json
{
	"error": {
		"code": "INVALID_SIGNATURE",
		"message": "BIP-340 Schnorr signature verification failed against scan_pubkey",
		"details": null
	}
}
```

| HTTP Status | Error Code             | Meaning                                                           |
| ----------- | ---------------------- | ----------------------------------------------------------------- |
| `400`       | `INVALID_PAYLOAD`      | Malformed JSON, invalid field, or malformed nonce.                |
| `400`       | `INVALID_ACCOUNT_ID`   | `account_id` does not match `sha256(network \| scan_pubkey)`.     |
| `400`       | `INVALID_KEY`          | A key is out of range or not on the curve.                        |
| `400`       | `INVALID_BIRTHDAY`     | Birthday below the network's minimum or ahead of the tip.         |
| `400`       | `INVALID_QUERY_PARAM`  | Invalid `since` or `limit`.                                       |
| `401`       | `MISSING_AUTH_HEADERS` | `X-SP-Timestamp`, `X-SP-Nonce` or `X-SP-Sig` missing.             |
| `401`       | `EXPIRED_TIMESTAMP`    | Timestamp unparsable or outside the allowed clock skew.           |
| `401`       | `REPLAYED_NONCE`       | Nonce already used within the replay window.                      |
| `401`       | `INVALID_SIGNATURE`    | Malformed signature, or it does not verify against `scan_pubkey`. |
| `404`       | `ACCOUNT_NOT_FOUND`    | The account is not registered on this node.                       |
| `404`       | `NOT_FOUND`            | Unknown route.                                                    |
| `413`       | `PAYLOAD_TOO_LARGE`    | Request body larger than 16 KB.                                   |
| `429`       | `RATE_LIMITED`         | Request quota exceeded for this IP or account.                    |
| `503`       | `NODE_UNAVAILABLE`     | elementsd did not give an event's transaction; try again later.   |

---

## 6. Limits & Retention

- **Pagination**: default 100, at most 500 events per request.
- **Recipient limit**: $K_{max} = 2323$ outputs per recipient group (ELIP-352).
- **Dust limit**: `0`. Confidential amounts cannot be inspected, so nothing is filtered by value.
- **Rate limits** (defaults, configurable):
  - reads (`GET /status`, `GET /events`, `GET /v1/info`): 120 per minute per IP, 60 per minute per account;
  - writes (`PUT`, `PATCH`, `DELETE`): 10 per minute per IP;
  - registrations: 10 new accounts per IP per 24 hours.
- **Retention**: an account whose events were not read for more than `RETENTION_MONTHS` (default 6) is deleted together with its encrypted scan key, events and outputs. The wallet is not warned. It registers again on its next sync, with the birthday it stored at its last rescan.
