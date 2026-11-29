import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME_ENV_NAME } from '../lib/brand.mjs';
import { LAYOUT } from '../lib/layout.mjs';
import { createMcpSession } from '../lib/mcp-transport.mjs';
import { fixtureContextFile } from './helpers/stack-fixture.mjs';

// NOTES-1: a saved note keeps one name through its corrections. Every store
// here is written through the repository's own commands in a temporary
// project; nothing is sent to any host.
const CLI = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));
const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PRECISE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function project(t, { stacks = ['orders'] } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'notes-1-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'home'));
  const env = { PATH: process.env.PATH, HOME: join(root, 'home'), [HOME_ENV_NAME]: join(root, 'machine'),
    API_FRICTION_OFF: '1', NO_COLOR: '1', ORDERS_KEY: 'fixture-value-not-a-credential' };
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture');
  const cli = (args, cwd = repo) => {
    const run = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8', timeout: 60_000 });
    let value; try { value = JSON.parse(run.stdout); } catch { /* not JSON */ }
    return { code: run.status, stdout: run.stdout, stderr: run.stderr, value };
  };
  const json = (args, cwd) => { const r = cli(args, cwd); assert.equal(r.code, 0, r.stdout + r.stderr); return r.value; };
  for (const name of stacks) json(['stack', 'add', name, '--base-url', 'http://127.0.0.1:9', '--auth', 'bearer:ORDERS_KEY', '--json']);
  const show = (stack, op, cwd) => json(['show', '--stack', stack, ...(op ? [op] : []), '--history'], cwd);
  const records = (stack, op, cwd) => show(stack, op, cwd).note_history.records;
  const file = (name = 'orders', cwd = repo) => fixtureContextFile(cwd, name);
  const stored = (name = 'orders', cwd = repo) => JSON.parse(readFileSync(file(name, cwd), 'utf8'));
  return { root, repo, env, cli, json, show, records, file, stored };
}
const byText = (rows, text) => rows.find(row => row.text === text);

test('N1-01 a saved note has a stored identifier, and the same text the same day in a second stack has another', t => {
  const p = project(t, { stacks: ['orders', 'billing'] });
  const text = 'Pagination uses a cursor, never a page number.';
  const first = p.json(['note', '--stack', 'orders', 'GET /items', text, '--json']);
  p.json(['note', '--stack', 'billing', 'GET /items', text, '--json']);
  const [orders] = p.records('orders', 'GET /items'), [billing] = p.records('billing', 'GET /items');
  assert.equal(orders.text, text); assert.equal(billing.text, text);
  assert.match(orders.identifier, UUID);
  assert.equal(orders.identifier_stored, true);
  assert.equal(first.identifier, orders.identifier, 'the receipt names the same note');
  assert.equal(orders.revision, 1); assert.equal(orders.revisions, 1);
  assert.notEqual(orders.identifier, billing.identifier);
  assert.deepEqual(p.stored().operations['GET /items'].note_identifiers, [{ identifier: orders.identifier, first: orders.id }]);
});

test('N1-02 a correction keeps the note identifier as revision 2, and revision 1 stays reviewable by its hash', t => {
  const p = project(t);
  p.json(['note', '--stack', 'orders', 'GET /items', 'Pages hold 20 items.', '--json']);
  const [one] = p.records('orders', 'GET /items');
  const fix = p.json(['note', '--stack', 'orders', 'GET /items', 'Pages hold 50 items.', '--supersedes', one.id, '--json']);
  const rows = p.records('orders', 'GET /items'), before = byText(rows, 'Pages hold 20 items.'), after = byText(rows, 'Pages hold 50 items.');
  assert.equal(after.identifier, one.identifier);
  assert.equal(after.revision, 2); assert.equal(after.revisions, 2);
  assert.equal(fix.identifier, one.identifier); assert.equal(fix.revision, 2);
  assert.match(after.provenance.recorded_at, PRECISE);
  assert.equal(after.last_changed_at, after.provenance.recorded_at, 'the last change is the correction');
  assert.equal(before.revision, 1); assert.ok(before.superseded, 'revision 1 is history, not active guidance');
  const history = p.cli(['show', '--stack', 'orders', 'GET /items', '--human', '--history']).stdout;
  assert.ok(history.includes('Pages hold 20 items.') && history.includes(one.id));
  const reviewed = p.json(['review', '--stack', 'orders', 'GET /items', '--note', one.id, '--decision', 'disputed', '--by', 'Alex', '--actor', 'person', '--reason', 'Superseded wording.', '--json']);
  assert.equal(reviewed.reviews[0].note_id, one.id);
  assert.equal(reviewed.reviews[0].identifier, one.identifier); assert.equal(reviewed.reviews[0].revision, 1);
});

test('N1-03 two corrections read as revisions 1, 2 and 3 of one note, and correcting an old revision still refuses', t => {
  const p = project(t);
  const texts = ['Limit is 10 per second.', 'Limit is 20 per second.', 'Limit is 20 per second per key.'];
  p.json(['note', '--stack', 'orders', 'GET /items', texts[0], '--json']);
  for (const [index, text] of texts.slice(1).entries()) {
    const current = byText(p.records('orders', 'GET /items'), texts[index]);
    p.json(['note', '--stack', 'orders', 'GET /items', text, '--supersedes', current.id, '--json']);
  }
  const rows = p.records('orders', 'GET /items');
  assert.deepEqual(texts.map(text => byText(rows, text).revision), [1, 2, 3]);
  assert.equal(new Set(rows.map(row => row.identifier)).size, 1);
  assert.ok(rows.every(row => row.revisions === 3));
  assert.deepEqual(p.show('orders', 'GET /items').note_history.active.map(row => row.text), [texts[2]]);
  const stale = p.cli(['note', '--stack', 'orders', 'GET /items', 'Limit is 30 per second.', '--supersedes', byText(rows, texts[0]).id, '--json']);
  assert.equal(stale.code, 3);
  assert.equal(stale.value.refused ?? stale.value.error?.code, 'NOTE_ALREADY_SUPERSEDED');
  assert.equal(p.records('orders', 'GET /items').length, 3, 'nothing was saved');
});

test('N1-04 an alongside note is a new note with its own identifier, and both stay active', t => {
  const p = project(t);
  p.json(['note', '--stack', 'orders', 'GET /items', 'Sorted by creation time.', '--json']);
  p.json(['note', '--stack', 'orders', 'GET /items', 'Deleted items are omitted.', '--alongside', '--json']);
  const active = p.show('orders', 'GET /items').note_history.active;
  assert.deepEqual(active.map(row => row.text).sort(), ['Deleted items are omitted.', 'Sorted by creation time.']);
  assert.notEqual(active[0].identifier, active[1].identifier);
  assert.ok(active.every(row => row.revision === 1 && row.identifier_stored));
});

test('N1-05 show --history gives what changed between each revision and the one before, in JSON and human form', t => {
  const p = project(t);
  const texts = ['Refunds settle in 5 days.', 'Refunds settle in 3 business days.', 'Refunds settle in 3 business days; partial refunds accumulate.'];
  p.json(['note', '--stack', 'orders', 'POST /refunds', texts[0], '--json']);
  for (const [index, text] of texts.slice(1).entries())
    p.json(['note', '--stack', 'orders', 'POST /refunds', text, '--supersedes', byText(p.records('orders', 'POST /refunds'), texts[index]).id, '--json']);
  const rows = p.records('orders', 'POST /refunds');
  assert.equal(byText(rows, texts[0]).changes, undefined, 'the first revision has nothing before it');
  for (const [index, text] of texts.slice(1).entries()) {
    const row = byText(rows, text), before = texts[index];
    assert.equal(row.previous_revision, byText(rows, before).id);
    const side = ops => row.changes.filter(part => ops.includes(part.op)).map(part => part.text).join('');
    assert.equal(side(['kept', 'removed']), before, 'kept and removed words give the revision before');
    assert.equal(side(['kept', 'added']), text, 'kept and added words give this revision');
    assert.ok(row.changes.some(part => part.op !== 'kept'));
  }
  const human = p.cli(['show', '--stack', 'orders', 'POST /refunds', '--human', '--history']).stdout;
  assert.match(human, /Changed from revision 1: Refunds settle in \[-5-\]\{\+3\+\} \{\+business \+\}days\./u);
  assert.match(human, /Changed from revision 2: Refunds settle in 3 business days\{\+; partial refunds accumulate\+\}\./u);
});

// A store as the starting revision leaves it: the same commands, with no
// stored identifiers (that build writes none; it writes these notes'
// provenance in the same form because by and actor are given).
function olderStore(p) {
  p.json(['note', '--stack', 'orders', 'GET /items', 'Pages hold 20 items.', '--by', 'Alex', '--actor', 'person', '--json']);
  const [one] = p.records('orders', 'GET /items');
  p.json(['note', '--stack', 'orders', 'GET /items', 'Pages hold 50 items.', '--supersedes', one.id, '--by', 'Alex', '--actor', 'person', '--json']);
  const two = byText(p.records('orders', 'GET /items'), 'Pages hold 50 items.');
  p.json(['review', '--stack', 'orders', 'GET /items', '--note', two.id, '--decision', 'trusted', '--by', 'Alex', '--actor', 'person', '--json']);
  p.json(['note', '--stack', 'orders', 'GET /users', 'Users are sorted by name.', '--by', 'Alex', '--actor', 'person', '--json']);
  const ctx = p.stored();
  for (const entry of Object.values(ctx.operations)) delete entry.note_identifiers;
  writeFileSync(p.file(), `${JSON.stringify(ctx, null, 2)}\n`);
  return ctx;
}
const recorded = entry => JSON.stringify(['notes', 'notes_provenance', 'notes_superseded', 'note_replacements', 'note_reviews', 'note_retirements']
  .map(field => entry[field] ?? null));

test('N1-06 an existing store reads as one note with two revisions, and the first write leaves its records byte-identical', t => {
  const p = project(t);
  const before = olderStore(p);
  const read = p.records('orders', 'GET /items');
  assert.equal(read.length, 2);
  assert.equal(new Set(read.map(row => row.identifier)).size, 1, 'one note');
  assert.deepEqual(read.map(row => [row.text, row.revision, row.identifier_stored]),
    [['Pages hold 20 items.', 1, false], ['Pages hold 50 items.', 2, false]]);
  assert.deepEqual(p.stored(), before, 'reading wrote nothing');
  p.json(['note', '--stack', 'orders', 'GET /orders', 'Orders are immutable after payment.', '--json']);
  const after = p.stored();
  for (const [op, entry] of Object.entries(before.operations))
    assert.deepEqual(after.operations[op], entry, `${op}: an entry the write did not change keeps every byte`);
  p.json(['note', '--stack', 'orders', 'GET /items', 'Pages hold 50 items at most.', '--alongside', '--json']);
  const written = p.stored().operations['GET /items'];
  for (const field of ['notes', 'notes_provenance', 'notes_superseded', 'note_replacements', 'note_reviews'])
    assert.deepEqual(written[field].slice(0, (before.operations['GET /items'][field] ?? []).length), before.operations['GET /items'][field] ?? [], `${field} keeps its existing bytes`);
  const shown = p.show('orders', 'GET /items');
  assert.equal(shown.note_history.state, 'healthy'); assert.deepEqual(shown.note_history.issues, []);
  assert.deepEqual(shown.note_history.records.slice(0, 2).map(row => [row.identifier, row.identifier_stored]), read.map(row => [row.identifier, true]));
  assert.equal(byText(shown.note_projection.records, 'Pages hold 50 items.').review.state, 'trusted');
  assert.equal(p.show('orders', 'GET /users').note_history.state, 'healthy');
});

test('N1-07 two copies of an existing store, each upgraded by its own first write, store the same identifiers, and a lost row derives the same one again', t => {
  const p = project(t);
  olderStore(p);
  const copies = ['a', 'b'].map(name => { const dir = join(p.root, `copy-${name}`); cpSync(p.repo, dir, { recursive: true }); return dir; });
  p.json(['note', '--stack', 'orders', 'GET /items', 'Copy A was here.', '--alongside', '--json'], copies[0]);
  p.json(['note', '--stack', 'orders', 'GET /items', 'Copy B was here.', '--alongside', '--json'], copies[1]);
  const [a, b] = copies.map(dir => p.stored('orders', dir).operations['GET /items'].note_identifiers);
  const before = p.records('orders', 'GET /items').filter(row => row.revision === 1).map(row => row.id);
  assert.deepEqual(a.filter(row => before.includes(row.first)), b.filter(row => before.includes(row.first)));
  assert.equal(a.filter(row => before.includes(row.first)).length, 1, 'the corrected note has one row');
  // A row lost (a hand edit, a one-sided merge) reads back with the value it held.
  const ctx = p.stored('orders', copies[0]), entry = ctx.operations['GET /items'];
  const held = new Map(entry.note_identifiers.map(row => [row.first, row.identifier]));
  delete entry.note_identifiers;
  writeFileSync(p.file('orders', copies[0]), `${JSON.stringify(ctx, null, 2)}\n`);
  for (const row of p.records('orders', 'GET /items', copies[0]))
    assert.deepEqual([row.identifier, row.identifier_stored], [held.get(row.first_revision), false], row.text);
});

test('N1-07 a write stores a row for every note in the entry it changes and in no other entry', t => {
  const p = project(t);
  olderStore(p);
  const base = join(p.root, 'base');
  cpSync(p.repo, base, { recursive: true });
  const latest = (dir, op) => p.records('orders', op, dir).find(row => !row.superseded).id;
  // Each write on a copy of a store written without rows: the entry it
  // changes, the command, and an entry it does not change.
  const writes = [
    ['correction', 'GET /items', dir => ['note', '--stack', 'orders', 'GET /items', 'Pages hold 100 items.', '--supersedes', latest(dir, 'GET /items'), '--evidence', 'run-none', '--json'], 'GET /users'],
    ['retirement', 'GET /users', dir => ['note', '--stack', 'orders', 'GET /users', 'The users listing was removed.', '--retires', latest(dir, 'GET /users'), '--reason', 'removed', '--json'], 'GET /items'],
    ['review', 'GET /items', dir => ['review', '--stack', 'orders', 'GET /items', '--note', latest(dir, 'GET /items'), '--decision', 'run-requested', '--by', 'Alex', '--actor', 'person', '--reason', 'Check the page size.', '--json'], 'GET /users'],
    ['alongside', 'GET /items', () => ['note', '--stack', 'orders', 'GET /items', 'Items are sorted by id.', '--alongside', '--json'], 'GET /users'],
  ];
  for (const [name, op, args, other] of writes) {
    const dir = join(p.root, name);
    cpSync(base, dir, { recursive: true });
    const before = new Map(p.records('orders', op, dir).map(row => [row.first_revision, row.identifier]));
    const r = p.cli(args(dir), dir);
    assert.equal(r.code, 0, `${name}: ${r.stdout}${r.stderr}`);
    const ctx = p.stored('orders', dir), notes = [...new Set(p.records('orders', op, dir).map(row => row.first_revision))];
    assert.deepEqual(ctx.operations[op].note_identifiers.map(row => row.first).sort(), notes.sort(), `${name}: one row for each note in ${op}`);
    for (const row of ctx.operations[op].note_identifiers) if (before.has(row.first))
      assert.equal(row.identifier, before.get(row.first), `${name}: the row holds what reads showed before it was stored`);
    assert.equal(ctx.operations[other].note_identifiers, undefined, `${name}: ${other} holds no rows`);
  }
});

test('N1-10 --by and --actor are accepted on every note kind, and each new note records a precise time', t => {
  const p = project(t);
  p.json(['note', '--stack', 'orders', 'GET /items', 'Operation note by a person.', '--by', 'Alex', '--actor', 'person', '--json']);
  p.json(['note', '--stack', 'orders', '--scope', 'stack', 'Stack fact by a person.', '--by', 'Alex', '--actor', 'person', '--json']);
  p.json(['note', '--stack', 'orders', '--env', 'default', '--scope', 'account', 'Account fact by an agent.', '--by', 'Helper', '--actor', 'agent', '--shared', '--json']);
  const ctx = p.stored(), account = Object.values(ctx.account_facts)[0];
  for (const [entry, by, actor] of [[ctx.operations['GET /items'], 'Alex', 'person'], [ctx.stack_facts, 'Alex', 'person'], [account, 'Helper', 'agent']]) {
    const [provenance] = entry.notes_provenance;
    assert.equal(provenance.by, by); assert.equal(provenance.actor, actor);
    assert.match(provenance.recorded_at, PRECISE);
  }
  const facts = p.json(['show', '--stack', 'orders', '--env', 'default', '--scope', 'account', '--history']);
  assert.equal(facts.records[0].text, 'Account fact by an agent.');
  assert.match(facts.records[0].identifier, UUID);
});

test('N1-11 a note saved with no --actor is written on every kind and stores no author kind', t => {
  const p = project(t);
  p.json(['note', '--stack', 'orders', 'GET /items', 'Operation note, no author kind.', '--by', 'Alex', '--json']);
  p.json(['note', '--stack', 'orders', '--scope', 'stack', 'Stack fact, no author kind.', '--json']);
  p.json(['note', '--stack', 'orders', '--env', 'default', '--scope', 'account', 'Account fact, no author kind.', '--shared', '--json']);
  const ctx = p.stored(), account = Object.values(ctx.account_facts)[0];
  for (const [entry, text] of [[ctx.operations['GET /items'], 'Operation note, no author kind.'], [ctx.stack_facts, 'Stack fact, no author kind.'], [account, 'Account fact, no author kind.']]) {
    assert.deepEqual(entry.notes, [text]);
    assert.equal(Object.hasOwn(entry.notes_provenance[0], 'actor'), false);
  }
});

test('N1-13 the note tools return the identifier and revision wherever they return a note hash', async t => {
  const p = project(t);
  p.json(['note', '--stack', 'orders', 'GET /items', 'Pages hold 20 items.', '--json']);
  const [one] = p.records('orders', 'GET /items');
  p.json(['note', '--stack', 'orders', 'GET /items', 'Pages hold 50 items.', '--supersedes', one.id, '--json']);
  const two = byText(p.records('orders', 'GET /items'), 'Pages hold 50 items.');
  const session = createMcpSession({ command: process.execPath, args: [SERVER], cwd: p.repo, env: p.env, timeoutMs: 30_000 });
  t.after(() => session.close());
  await session.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'notes-1', version: '1' } });
  await session.notify('notifications/initialized');
  const call = async (name, args) => JSON.parse((await session.request('tools/call', { name, arguments: args })).result.content[0].text);
  const context = await call('api_note_context', { operation: 'GET /items', stack: 'orders' });
  const record = context.note_context.records.find(row => row.id === two.id);
  assert.equal(record.identifier, one.identifier); assert.equal(record.revision, 2);
  p.json(['note', '--stack', 'orders', '--scope', 'stack', 'Pages are numbered from one.', '--json']);
  const found = await call('api_note_context', { search: 'pages' });
  const match = kind => found.matches.find(row => row.kind === kind);
  assert.deepEqual([match('operation-note').note_id, match('operation-note').identifier, match('operation-note').revision], [two.id, one.identifier, 2]);
  const [fact] = p.show('orders').stack_facts.note_history.records;
  assert.deepEqual([match('stack-fact').note_id, match('stack-fact').identifier, match('stack-fact').revision], [fact.id, fact.identifier, 1]);
  const review = await call('api_note_review', { operation: 'GET /items', stack: 'orders', notes: [two.id], decision: 'run-requested', reason: 'Check the page size.', by: 'Alex', actor: 'person' });
  assert.deepEqual([review.reviews[0].note_id, review.reviews[0].identifier, review.reviews[0].revision], [two.id, one.identifier, 2]);
  const retired = await call('api_note_retire', { operation: 'GET /items', stack: 'orders', retires: two.id, reason: 'removed', text: 'The listing was removed.', by: 'Alex', actor: 'person', evidence: [] });
  assert.equal(retired.retires, two.id, JSON.stringify(retired));
  assert.deepEqual([retired.identifier, retired.revision, retired.retires_revision], [one.identifier, 3, 2]);
});

test('N1-14 a note moved with its operation keeps its identifier and revisions in the other stack', t => {
  const p = project(t, { stacks: ['orders', 'billing'] });
  // A note this build wrote, and a corrected note that existed before the
  // upgrade and has had its identifier stored by a first write.
  olderStore(p);
  p.json(['note', '--stack', 'orders', 'GET /items', 'Items carry a stable id.', '--alongside', '--json']);
  // One more pre-upgrade operation whose identifiers are not yet stored.
  const ctx = p.stored();
  delete ctx.operations['GET /users'].note_identifiers;
  writeFileSync(p.file(), `${JSON.stringify(ctx, null, 2)}\n`);
  const view = (stack, op) => p.records(stack, op).map(row => [row.text, row.identifier, row.revision, row.revisions]);
  const items = view('orders', 'GET /items'), users = view('orders', 'GET /users');
  assert.equal(new Set(items.map(([, id]) => id)).size, 2);
  for (const op of ['GET /items', 'GET /users']) p.json(['stack', 'move', '--to', 'billing', op, '--from', 'orders', '--json']);
  assert.deepEqual(view('billing', 'GET /items'), items);
  assert.deepEqual(view('billing', 'GET /users'), users, 'a not-yet-stored note keeps the name it had where it sat');
  assert.ok(p.records('billing', 'GET /users').every(row => row.identifier_stored));
  assert.equal(p.stored().operations['GET /items'], undefined);
});
