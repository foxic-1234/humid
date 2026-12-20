# Tweak server

A Silent Payments (ELIP-352) tweak index for Liquid. It follows an elementsd node and serves, per block, what a wallet needs to find its payments without listing every block on an explorer:

- the tweak `input_hash · A` of each transaction that can pay a Silent Payment, with its Taproot outputs;
- every spend of a Taproot output, for the wallet's spent index;
- the unconfirmed transactions of the mempool, so a payment shows before its block.

The server holds no key and serves the same data to every wallet: the wallet computes `S = b_scan · tweak` itself. What the wallet checks, and what it trusts the server with, is in `docs/wallet-scanner-security.md`.

## API

- `GET /v1/info` → `{ network, startHeight, tip: { height, hash } | null }`; `network` is `mainnet`, `testnet` or `regtest`.
- `GET /v1/blocks/:from/:to` (at most 1000 blocks) →
  ```json
  { "blocks": [ { "height": 1, "hash": "…", "prev": "…", "time": 0,
      "txs": [ { "txid": "…", "tweak": "02…", "outs": [[1, "<x-only key>"]] } ],
      "spends": [ ["<txid>", 0, "<spending txid>", "<fee sats or null>"] ] } ] }
  ```
  A range outside the indexed blocks answers 404. Blocks ten deep or more are cacheable.
- `GET /v1/mempool` →
  ```json
  { "txs": [ { "txid": "…", "tweak": "02…" | null, "outs": [[0, "<x-only key>"]],
      "spends": [["<txid>", 0]], "hex": "<serialized transaction>" } ], "truncated": false }
  ```
  The unconfirmed transactions with a Taproot output or spend, each with its serialization: the wallet unblinds a payment without asking an explorer for that one transaction. `truncated` is true while some are not fetched yet or the list would pass 5000 transactions or 8 MiB. Read only once the index is at the tip; 503 before that. Each answer has an `ETag`: a client that sends it back in `If-None-Match` gets `304` with no body while the list stays the same.

## Running

On a server, run it in Docker next to elementsd: see `deploy/silent-payments`. By hand:

elementsd needs `getblock` verbosity 3 (Elements 23 or later), which gives each input its prevout, and `txindex=1`: the prevouts of a mempool transaction come from its parents.

```bash
NETWORK=mainnet ELEMENTSD_RPC_URL=http://127.0.0.1:7041 ELEMENTSD_RPC_USER=user ELEMENTSD_RPC_PASS=pass \
START_HEIGHT=2900000 bun run tweak-server:start
```

| Variable              | Default                     | Meaning                                                    |
| --------------------- | --------------------------- | ---------------------------------------------------------- |
| `NETWORK`             | `testnet`                   | `mainnet`, `testnet` or `regtest`; elementsd must match    |
| `HOST`, `PORT`        | `127.0.0.1`, `3352`         | Where to listen; put a TLS proxy in front                  |
| `DB_PATH`             | `tweak-server-<network>.db` | SQLite database                                            |
| `ELEMENTSD_RPC_*`     | `http://127.0.0.1:7041`     | `_URL`, `_USER`, `_PASS` of elementsd's RPC                |
| `START_HEIGHT`        | `0`                         | First block indexed on an empty database                   |
| `POLICY_ASSET`        | L-BTC of the network        | Asset fees are counted in (set it for regtest)             |
| `BATCH_SIZE`          | `100`                       | Blocks stored per step                                     |
| `RPC_CONCURRENCY`     | `8`                         | `getblock` calls in flight                                 |
| `POLL_INTERVAL_MS`    | `5000`                      | Pause between steps once at the tip                        |
| `MEMPOOL_POLL_INTERVAL_MS` | `3000`                 | How often the mempool is read                              |
| `REQUESTS_PER_MINUTE` | `600`                       | Requests per client IP; `0` for no limit                   |
| `TRUSTED_PROXY_HOPS` | `0` | Reverse proxies in front; the client IP is then read from `X-Forwarded-For` |
| `LOG_LEVEL`           | (unset)                     | `debug` also logs mempool transactions skipped for a retry |
| `SECP256K1_LIB`       | system `libsecp256k1`       | Path of libsecp256k1 for the tweaks; without it JavaScript computes them, slower |

To index from a lower height later, delete the database: the server only extends the range it has upward.

In the wallet, open the chain settings, choose **Tweak server** under **How payments are found**, and enter the server's URL (without `/v1`).
