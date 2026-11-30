'use strict';
// Partial void: three youth signed in on one group transaction, one of them
// by mistake. Voiding just him must leave the other two exactly as they were.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-partialvoid-'));
const PNG_1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let server, base, adminCookie, doorCookie, db, eventId;
let n = 0;
const uuid = () => `pv-uuid-${++n}`;
const ids = {};

async function req(method, url, { body, cookie } = {}) {
  const headers = cookie ? { cookie } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json };
}

before(async () => {
  require('../server/migrate');
  ({ db } = require('../server/db'));
  const auth = require('../server/auth');
  db.prepare(`INSERT INTO staff (name, role, password_hash) VALUES ('Admin T', 'admin', ?)`).run(auth.hashSecret('pw'));
  db.prepare(`INSERT INTO staff (name, role, pin_hash) VALUES ('Door T', 'door', ?)`).run(auth.hashSecret('1234'));
  const add = (first, last, youth) => Number(db.prepare(
    'INSERT INTO person (is_youth, first_name, last_name) VALUES (?, ?, ?)').run(youth, first, last).lastInsertRowid);
  ids.ben = add('Ben', 'Andrews', 1);
  ids.cal = add('Cal', 'Andrews', 1);
  ids.dan = add('Danny', 'Anderson', 1);
  ids.eli = add('Eli', 'Baker', 1);
  ids.fay = add('Fay', 'Andrews', 0);
  for (const y of [ids.ben, ids.cal, ids.dan, ids.eli]) {
    db.prepare('INSERT INTO person_guardian (youth_id, guardian_id, authorized) VALUES (?, ?, 1)').run(y, ids.fay);
  }
  const app = require('../server/index');
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (staff_id, pin) => (await fetch(base + '/api/login', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ staff_id, pin }) }))
    .headers.get('set-cookie').split(';')[0];
  adminCookie = await login(1, 'pw');
  doorCookie = await login(2, '1234');
  eventId = (await req('POST', '/api/events', { cookie: adminCookie, body: {
    title: 'Weekly Meeting', start_at: new Date(Date.now() - 3600e3).toISOString(),
    end_at: new Date(Date.now() + 4 * 3600e3).toISOString() } })).json.id;
});
after(() => server && server.close());

const signIn = async (people) => must(await req('POST', '/api/txn', { cookie: doorCookie, body: {
  client_uuid: uuid(), direction: 'in', event_id: eventId,
  entries: people.map((person_id) => ({ person_id })), signer_person_id: ids.fay, signature_data: PNG_1x1 } })).txn_id;
const signOut = async (people) => must(await req('POST', '/api/txn', { cookie: doorCookie, body: {
  client_uuid: uuid(), direction: 'out',
  entries: people.map((person_id) => ({ person_id })), signer_person_id: ids.fay, signature_data: PNG_1x1 } })).txn_id;
const must = (r) => { assert.equal(r.status, 200, JSON.stringify(r.json)); return r.json; };
const onSite = (pid) => !!db.prepare(
  `SELECT 1 FROM txn_person tp JOIN txn t ON t.id = tp.txn_id
    WHERE tp.person_id = ? AND tp.open = 1 AND t.voided_by_txn_id IS NULL`).get(pid);
// what reports count: un-voided sign-ins at the event
const signedIn = (pid) => db.prepare(
  `SELECT COUNT(*) c FROM txn_person tp JOIN txn t ON t.id = tp.txn_id
    WHERE tp.person_id = ? AND t.event_id = ? AND t.direction = 'in' AND t.voided_by_txn_id IS NULL
      AND t.client_uuid NOT LIKE 'void-%'`).get(pid, eventId).c;
const peopleOn = (txnId) => db.prepare('SELECT person_id FROM txn_person WHERE txn_id = ? ORDER BY person_id')
  .all(txnId).map((r) => r.person_id);

test('void one youth off a group sign-in; the others are untouched', async () => {
  const tin = await signIn([ids.ben, ids.cal, ids.dan]);
  const r = await req('POST', `/api/admin/txns/${tin}/void`, { cookie: adminCookie, body: { person_ids: [ids.dan] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.already_sent, []);

  const orig = db.prepare('SELECT * FROM txn WHERE id = ?').get(tin);
  assert.equal(orig.voided_by_txn_id, null, 'the group sign-in itself is not voided');
  assert.deepEqual(peopleOn(tin), [ids.ben, ids.cal]);
  assert.ok(onSite(ids.ben) && onSite(ids.cal));
  assert.equal(onSite(ids.dan), false);
  assert.equal(signedIn(ids.dan), 0, 'no longer counted as signed in');

  // his row lives on a voided copy with the same time, signer and signature
  const [[copyId, markerId]] = r.json.voided;
  const copy = db.prepare('SELECT * FROM txn WHERE id = ?').get(copyId);
  assert.equal(copy.voided_by_txn_id, markerId);
  assert.deepEqual([copy.signed_at, copy.signer_person_id, copy.signature_path, copy.event_id],
    [orig.signed_at, orig.signer_person_id, orig.signature_path, orig.event_id]);
  assert.deepEqual(peopleOn(copyId), [ids.dan]);
  const corr = db.prepare(`SELECT * FROM txn_correction WHERE kind = 'split'`).get();
  assert.deepEqual([corr.person_id, corr.from_txn_id, corr.to_txn_id, corr.staff_id], [ids.dan, tin, copyId, 1]);

  // the rest of the group signs out normally
  await signOut([ids.ben, ids.cal]);
  assert.equal(onSite(ids.ben) || onSite(ids.cal), false);
});

test('a youth already signed out: his whole visit goes, the group keeps theirs', async () => {
  const tin = await signIn([ids.ben, ids.eli]);
  const tout = await signOut([ids.ben, ids.eli]);
  const r = await req('POST', `/api/admin/txns/${tin}/void`, { cookie: adminCookie, body: { person_ids: [ids.eli] } });
  assert.equal(r.status, 200);
  assert.equal(r.json.voided.length, 2, 'his sign-in and his sign-out');
  assert.deepEqual(peopleOn(tin), [ids.ben]);
  assert.deepEqual(peopleOn(tout), [ids.ben]);
  assert.equal(db.prepare('SELECT voided_by_txn_id v FROM txn WHERE id = ?').get(tout).v, null);
  assert.equal(onSite(ids.eli), false, 'not put back on site');
  const outs = db.prepare(
    `SELECT COUNT(*) c FROM txn_person tp JOIN txn t ON t.id = tp.txn_id
      WHERE tp.person_id = ? AND t.direction = 'out' AND t.voided_by_txn_id IS NULL
        AND t.client_uuid NOT LIKE 'void-%' AND t.event_id = ?`).get(ids.eli, eventId).c;
  assert.equal(outs, 0, 'no live sign-out left for the voided visit');
});

test('void one youth off a group sign-out puts only him back on site', async () => {
  const tin = await signIn([ids.cal, ids.dan]);
  const tout = await signOut([ids.cal, ids.dan]);
  const r = await req('POST', `/api/admin/txns/${tout}/void`, { cookie: adminCookie, body: { person_ids: [ids.dan] } });
  assert.equal(r.status, 200);
  assert.equal(onSite(ids.dan), true);
  assert.equal(onSite(ids.cal), false);
  assert.deepEqual(peopleOn(tin), [ids.cal, ids.dan], 'the sign-in is not split');
  await signOut([ids.dan]);
  assert.equal(onSite(ids.dan), false);
});

test('everyone checked is the ordinary whole-transaction void; bad input is refused', async () => {
  const tin = await signIn([ids.ben, ids.cal]);
  assert.equal((await req('POST', `/api/admin/txns/${tin}/void`,
    { cookie: adminCookie, body: { person_ids: [ids.eli] } })).status, 400, 'someone not on it');
  const r = await req('POST', `/api/admin/txns/${tin}/void`,
    { cookie: adminCookie, body: { person_ids: [ids.ben, ids.cal] } });
  assert.equal(r.status, 200);
  assert.equal(db.prepare('SELECT voided_by_txn_id v FROM txn WHERE id = ?').get(tin).v, r.json.void_txn_id);
  assert.deepEqual(peopleOn(tin), [ids.ben, ids.cal], 'nothing split');
  assert.equal((await req('POST', `/api/admin/txns/${tin}/void`,
    { cookie: adminCookie, body: { person_ids: [ids.ben] } })).status, 409, 'already voided');
  assert.equal((await req('POST', `/api/admin/txns/${tin}/void`,
    { cookie: doorCookie, body: { person_ids: [ids.ben] } })).status, 403, 'admin only');
});

test('a pending portal push for the voided youth is dropped; a sent one is reported', async () => {
  const tin = await signIn([ids.ben, ids.cal, ids.dan]);
  await signOut([ids.ben, ids.cal, ids.dan]);
  // stand in for the queue (the event has no portal link in tests)
  db.prepare(`DELETE FROM tlc_attendance_push`).run();
  const q = db.prepare(`INSERT INTO tlc_attendance_push (event_id, person_id, tlc_event_id, status)
                        VALUES (?, ?, 'evfake000001', ?)`);
  q.run(eventId, ids.cal, 'pending');
  q.run(eventId, ids.dan, 'sent');
  const r = await req('POST', `/api/admin/txns/${tin}/void`,
    { cookie: adminCookie, body: { person_ids: [ids.cal, ids.dan] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.already_sent, ['Danny Anderson']);
  const left = db.prepare('SELECT person_id, status FROM tlc_attendance_push ORDER BY person_id').all();
  assert.deepEqual(left, [{ person_id: ids.dan, status: 'sent' }]);
});

test('reports do not count a voided visit (whole or partial void)', async () => {
  const solo = await signIn([ids.eli]);
  await req('POST', `/api/admin/txns/${solo}/void`, { cookie: adminCookie, body: {} });
  const group = await signIn([ids.ben, ids.eli]);
  await req('POST', `/api/admin/txns/${group}/void`, { cookie: adminCookie, body: { person_ids: [ids.eli] } });
  const sum = (await req('GET', `/api/admin/report/summary?event_id=${eventId}`, { cookie: adminCookie })).json;
  const eli = sum.find((r) => r.id === ids.eli);
  // every visit Eli ever had at this event was voided (earlier tests too)
  assert.ok(!eli || (eli.events_attended === 0 && eli.sign_ins === 0), JSON.stringify(eli));
  assert.ok(sum.find((r) => r.id === ids.ben).sign_ins >= 1);
  const csv = await fetch(`${base}/api/admin/export/attendance.csv?event_id=${eventId}`, { headers: { cookie: adminCookie } });
  const live = (await csv.text()).split(/\r?\n/).filter((l) => l.includes('Baker') && !/,yes\s*$/.test(l));
  assert.deepEqual(live, [], 'only voided rows remain for him, each flagged voided');
});
