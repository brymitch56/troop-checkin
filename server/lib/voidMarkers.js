'use strict';
// A void is append-only: a MARKER txn is written (same event and direction as
// the txn it voids, carrying a txn_person row for each person) and the
// original gets voided_by_txn_id. The marker itself is never voided, so a
// query that only checks `voided_by_txn_id IS NULL` counts the marker as a
// live sign-in or sign-out — a voided youth still showed as attended in the
// summary report. Anything that counts or lists visits must also exclude
// markers with this fragment (`t` = the txn alias).
//   void-…       Admin → Void (and void-move-… from a move that emptied a txn)
//   remove-…     On-site "remove" of a linked sign-in that held only that person
const NOT_MARKER = `(t.client_uuid NOT LIKE 'void-%' AND t.client_uuid NOT LIKE 'remove-%')`;
const isMarker = (uuid) => /^(void|remove)-/.test(String(uuid || ''));

module.exports = { NOT_MARKER, isMarker };
