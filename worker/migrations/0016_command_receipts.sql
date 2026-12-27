CREATE TABLE IF NOT EXISTS ledger_command_receipts (
  command_id TEXT PRIMARY KEY,
  op_name TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  generation TEXT NOT NULL,
  checkpoint_json TEXT,
  applied_at TEXT NOT NULL
) WITHOUT ROWID;
