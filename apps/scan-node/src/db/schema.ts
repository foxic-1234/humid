/**
 * Database schema definition and migration for scan-node.
 */

export const SCHEMA_SQL = `
-- Blocks table
CREATE TABLE IF NOT EXISTS blocks (
    height INTEGER PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    prev_hash TEXT NOT NULL,
    timestamp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_blocks_prev_hash ON blocks(prev_hash);

-- Transaction tweaks table (ELIP-352 / BIP-352)
CREATE TABLE IF NOT EXISTS tx_tweaks (
    txid TEXT PRIMARY KEY,
    block_height INTEGER NOT NULL,
    tweak TEXT NOT NULL,
    outpoint_l TEXT NOT NULL,
    outs TEXT -- JSON array of [vout, x-only key]; NULL in rows from before the column
);
CREATE INDEX IF NOT EXISTS idx_tx_tweaks_height ON tx_tweaks(block_height);

-- Registered Silent Payment accounts
CREATE TABLE IF NOT EXISTS accounts (
    account_id TEXT PRIMARY KEY,
    network TEXT NOT NULL,
    scan_pubkey TEXT NOT NULL,
    scan_priv_enc TEXT NOT NULL,
    dek_id TEXT NOT NULL,
    spend_pubkey TEXT NOT NULL,
    label_indices TEXT NOT NULL, -- JSON array of numbers
    birthday_height INTEGER NOT NULL,
    backfill_height INTEGER NOT NULL,
    last_seen_at TEXT NOT NULL,
    created_at TEXT NOT NULL
);

-- Detected events for accounts
CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    type TEXT NOT NULL,
    txid TEXT NOT NULL,
    vout INTEGER NOT NULL,
    k INTEGER NOT NULL,
    label_index INTEGER,
    block_height INTEGER,
    block_hash TEXT,
    block_time INTEGER,
    spent_in_txid TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_account_seq ON events(account_id, seq);

-- Current state of tracked outputs
CREATE TABLE IF NOT EXISTS outputs (
    account_id TEXT NOT NULL,
    txid TEXT NOT NULL,
    vout INTEGER NOT NULL,
    k INTEGER NOT NULL,
    label_index INTEGER,
    block_height INTEGER,
    block_hash TEXT,
    spent_in_txid TEXT,
    spent_block_height INTEGER,
    PRIMARY KEY (account_id, txid, vout)
);
CREATE INDEX IF NOT EXISTS idx_outputs_account ON outputs(account_id);
CREATE INDEX IF NOT EXISTS idx_outputs_txid_vout ON outputs(txid, vout);
CREATE INDEX IF NOT EXISTS idx_outputs_spent_height ON outputs(spent_block_height);

-- Anti-replay nonce cache table
CREATE TABLE IF NOT EXISTS auth_nonces (
    account_id TEXT NOT NULL,
    nonce TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, nonce)
);
CREATE INDEX IF NOT EXISTS idx_auth_nonces_created ON auth_nonces(created_at);
`;
