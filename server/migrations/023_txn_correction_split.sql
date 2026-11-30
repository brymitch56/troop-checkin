-- Partial void: voiding some people off a group transaction first SPLITS them
-- onto their own copy of it (same event, time, signer, signature), then voids
-- that copy like any other txn — so every query that already skips voided
-- txns keeps working. The split is recorded as a txn_correction 'split' row.
-- SQLite cannot widen a CHECK in place; nothing references this table, so it
-- is rebuilt.
CREATE TABLE txn_correction_new (
  id          INTEGER PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('move', 'copy', 'remove', 'split')),
  person_id   INTEGER NOT NULL REFERENCES person(id),
  from_txn_id INTEGER NOT NULL REFERENCES txn(id),
  to_txn_id   INTEGER REFERENCES txn(id),
  staff_id    INTEGER REFERENCES staff(id),
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO txn_correction_new (id, kind, person_id, from_txn_id, to_txn_id, staff_id, created_at)
  SELECT id, kind, person_id, from_txn_id, to_txn_id, staff_id, created_at FROM txn_correction;
DROP TABLE txn_correction;
ALTER TABLE txn_correction_new RENAME TO txn_correction;
CREATE INDEX idx_txn_correction_person ON txn_correction(person_id);
