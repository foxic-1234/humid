# Silent Payments Scan Node: Operations Runbook (ELIP-352)

- **Service**: Humid delegated Silent Payments scan node (`apps/scan-node`)
- **Specification**: [scan-node-protocol.md](scan-node-protocol.md)
- **Audience**: whoever deploys and runs a scan node

---

## 1. Deployment Shape

The node is a single Bun process with an embedded SQLite database. It runs next to one `elementsd` with `-txindex=1` and serves HTTP behind a TLS proxy (Caddy in `deploy/silent-payments`, which starts all of it; [step by step, in Russian](../deploy/silent-payments/README.md)).

```mermaid
flowchart TB
    PROXY["Caddy (TLS, security headers)"] --> API["scan-node (Bun): HTTP API"]
    subgraph Node["scan-node process"]
        API
        INGEST["Chain ingestor + spend tracker"]
        BF["Backfill worker"]
        RET["Retention worker"]
    end
    INGEST <--> DB[("SQLite (WAL)")]
    BF <--> DB
    RET <--> DB
    API <--> DB
    INGEST --> EL["elementsd (JSON-RPC, -txindex=1)"]
    BF --> EL
```

It is not built for horizontal scaling: the nonce replay cache and the rate limiters live in process memory, and SQLite is a local file. Run one instance per network.

### Mainnet and testnet

Each network has its own `elementsd`, scan node, database and `KMS_LOCAL_MASTER_KEY`. The compose file in `deploy/silent-payments` runs either network or both on one host, behind one domain with a path per network. The requests are signed over the path the node sees, so the proxy must strip that prefix, as the `Caddyfile` there does.

| Network | `NETWORK`        | `ELEMENTS_CHAIN` | Scanning floor (default `START_HEIGHT`) |
| ------- | ---------------- | ---------------- | --------------------------------------- |
| Mainnet | `liquid-mainnet` | `liquidv1`       | 3400000                                 |
| Testnet | `liquid-testnet` | `liquidtestnet`  | 2500000                                 |

The node checks `getblockchaininfo` before ingesting and refuses a chain that does not match `NETWORK`. `elementsd` runs with `-validatepegin=0`: the node only indexes blocks and needs no `bitcoind`. Wallets with a birthday below the floor are refused (`INVALID_BIRTHDAY`), so indexing starts at the floor unless `START_HEIGHT` is set.

The Humid extension uses a scan node only if the user picks one in the chain settings and agrees to share the scan key; otherwise it scans by itself.

Only ciphertext reaches the database: `scan_priv_enc` and a wrapped per-account data key. Backups of the database file do not expose scan keys without `KMS_LOCAL_MASTER_KEY`.

---

## 2. Environment Variables

| Variable                              | Default                 | Description                                                                                                       |
| ------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `NETWORK`                             | `liquid-testnet`        | `liquid-mainnet`, `liquid-testnet` or `liquid-regtest`                                                            |
| `PORT`                                | `3000`                  | HTTP port                                                                                                         |
| `HOST`                                | `0.0.0.0`               | Bind address                                                                                                      |
| `ELEMENTSD_RPC_URL`                   | `http://127.0.0.1:7041` | Elements JSON-RPC endpoint                                                                                        |
| `ELEMENTSD_RPC_USER`                  | `user`                  | Elements RPC user                                                                                                 |
| `ELEMENTSD_RPC_PASS`                  | `pass`                  | Elements RPC password                                                                                             |
| `DB_PATH`                             | `scan-node.db`          | SQLite database file                                                                                              |
| `KMS_LOCAL_MASTER_KEY`                | _(required)_            | 32-byte hex master key; the node refuses to start without it                                                      |
| `START_HEIGHT`                        | network floor           | First block the ingestor indexes; also the lowest accepted birthday                                               |
| `AUTH_TIMESTAMP_TOLERANCE_SEC`        | `300`                   | Allowed clock skew for signed requests                                                                            |
| `AUTH_NONCE_TTL_SEC`                  | `600`                   | Replay-protection window for nonces                                                                               |
| `RATE_LIMIT_READ_PER_MIN`             | `120`                   | Reads per minute per IP                                                                                           |
| `RATE_LIMIT_READ_PER_ACCOUNT_MIN`     | `60`                    | Reads per minute per account                                                                                      |
| `RATE_LIMIT_WRITE_PER_MIN`            | `10`                    | Writes per minute per IP                                                                                          |
| `RATE_LIMIT_REGISTRATIONS_PER_IP_24H` | `10`                    | New accounts per IP per 24 hours                                                                                  |
| `RETENTION_MONTHS`                    | `6`                     | Accounts unread for longer than this are deleted                                                                  |
| `BACKFILL_BATCH_SIZE`                 | `100`                   | Blocks per backfill batch                                                                                         |
| `BACKFILL_POLL_INTERVAL_MS`           | `3000`                  | Backfill polling interval                                                                                         |
| `TRUSTED_PROXY_HOPS`                  | `0`                     | Proxies in front of the node whose `X-Forwarded-For` is trusted (Caddy: 1)                                        |
| `CORS_ALLOWED_ORIGINS`                | _(none)_                | Comma-separated origins allowed to call the API from a browser page                                               |
| `SECP256K1_LIB`                       | system `libsecp256k1`   | Path of libsecp256k1 for curve arithmetic; without it JavaScript runs, slower (the log's `Curve arithmetic` line) |

---

## 3. Key Management

- Each account's `b_scan` is encrypted with its own data key (DEK), with the account ID as associated data. The DEK is wrapped with `KMS_LOCAL_MASTER_KEY` (AES-256-GCM).
- Store `KMS_LOCAL_MASTER_KEY` as a secret (`deploy/silent-payments/init.sh` generates one per network into `.env`). Losing it makes every stored scan key unreadable: client wallets then re-register on their next sync and the node backfills them again from their birthday.
- To rotate the master key, stop the node and run `bun run rotate-master-key` in `apps/scan-node` (in the image: `bun apps/scan-node/src/tools/rotateMasterKey.ts`) with `DB_PATH`, the current `KMS_LOCAL_MASTER_KEY` and the new one in `NEW_KMS_LOCAL_MASTER_KEY`. It re-wraps every DEK in one transaction and never decrypts a scan key. Nothing is written unless every account opens with the current key (or already with the new one, so an interrupted run can be repeated). An account registered while the tool runs keeps the old key, and the tool exits with an error; run it again with the node stopped. Then start the node with the new key. Backups taken before the rotation still open with the old key.

---

## 4. Retention

`RetentionWorker` runs daily and deletes accounts whose events were not read for more than `RETENTION_MONTHS`, together with their encrypted scan key, events and tracked outputs. This keeps scan keys of abandoned wallets off the node. A client wallet that comes back re-registers automatically on its next sync, with the birthday it stored at its last rescan.

---

## 5. Health Checks

- `GET /v1/info` (unauthenticated) returns the network, the indexed tip and `syncState` (`idle`, `syncing`, `synced`, `error`). The compose health check polls it.
- Compare `tipHeight` with `elementsd`'s `getblockcount`: a growing gap means the ingestor is stuck; `syncState: "error"` means the last sync step failed (see the logs).
- `GET /v1/accounts/{id}/events` answers `503 NODE_UNAVAILABLE` while `elementsd` does not give an event's transaction (logged as "Events: elementsd did not give a transaction"); wallets retry. `elementsd` needs `-txindex=1`: without it, mined transactions are missing and wallets discard their events.
- Logs go through a sanitizing logger that strips key material.

---

## 6. Disaster Recovery

### Database loss or corruption

1. Restore the latest snapshot to `DB_PATH` (a volume under `/data` in the compose file), or start with an empty file.
2. Start the node. The ingestor resumes from the stored tip and catches up with `elementsd`.
3. With an empty database, client wallets get `404` on their next sync, register again with their stored birthday, and the backfill worker rescans their history.

### Chain reorganization

1. The ingestor detects a hash mismatch and searches back up to 100 blocks for the common ancestor.
2. In one transaction it deletes the orphaned blocks and tweaks, drops orphaned outputs, restores outputs whose spends were reorganized out, and emits `reorged` events.
3. If no common ancestor is found within 100 blocks, ingestion stops with "manual intervention required". Restore a snapshot from before the fork, or re-index from `START_HEIGHT` with an empty database.

### Mempool

Mempool transactions are matched against accounts: a payment is reported as `found` with no block height, then as `confirmed` once mined. A payment that leaves the mempool without being mined is deleted and reported as `dropped`. A mempool transaction that spends a tracked output is reported as `spent` with no block height, once per transaction, and again with its block once mined; the output stays unspent in the database until then.
