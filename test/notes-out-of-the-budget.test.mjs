import './helpers/isolated-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { writeFileSync } from './helpers/layout-fixture.mjs';
import { createFixtureStack, fixtureContextFile } from './helpers/stack-fixture.mjs';
import { LAYOUT } from '../lib/layout.mjs';
import { HOME_ENV_NAME } from '../lib/brand.mjs';
import { resolveStack } from '../lib/stacks.mjs';
import { baselineNoteHistory, inspectNoteHistory } from '../lib/note-history.mjs';
import { CONTEXT_FILE, loadContextSnapshot, saveContextNote, openContextNoteBatch } from '../lib/context.mjs';
import { budgetTokens } from '../lib/budget-measure.mjs';
import { NOTE_TEXT_MAX } from '../lib/note-bound.mjs';

// Decision 0037: saved notes leave the response budget. Notes are delivered
// whole at every budget and bounded when they are written; the response stays
// summarized under the budget. Every request goes to a loopback server.
const client = new URL('../lib/client.mjs', import.meta.url).href;
const CLI = new URL('../bin/cli.mjs', import.meta.url).pathname;
const execute = promisify(execFile);

const FACTS = Array.from({ length: 4 }, (_, n) => `Stack fact ${n}: every endpoint on this stack needs the tenant header. marker-fact-${n}`);
const LESSONS = Array.from({ length: 6 }, (_, n) =>
  `Lesson ${n}: when the provider rejects this call the account usually lacks the reporting scope; check the dashboard first. marker-lesson-${n}`);
const history = notes => baselineNoteHistory({ notes, notes_provenance: notes.map(() => ({ by: 'fixture', at: '2026-11-30' })),
  notes_superseded: notes.map(() => null) });

async function fixture(t, handler, { facts = FACTS, lessons = LESSONS, context, auth, extraEnv = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'notes-out-of-budget-'));
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(root, 'openapi.json'), JSON.stringify({ openapi: '3.0.0', paths: { '/items/{id}': { get: {} } } }));
  createFixtureStack(root, { name: 'fixture', baseUrl: origin, contract: 'openapi.json', ...(auth ? { environmentConfig: { auth } } : {}) });
  writeFileSync(join(root, LAYOUT.directory, 'defaults.json'), JSON.stringify({ default_stack: 'fixture' }));
  writeFileSync(fixtureContextFile(root, 'fixture'), JSON.stringify(context ?? { v: 0, api: {},
    ...(facts.length ? { stack_facts: history(facts) } : {}),
    operations: { 'GET /items/{id}': history(lessons) } }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(API_|SANNR_)/.test(key)) delete env[key];
  Object.assign(env, { API_CONTEXT_DIR: root, API_EVIDENCE: join(root, 'evidence'), API_USAGE_LOG: join(root, 'usage.jsonl'),
    [HOME_ENV_NAME]: join(root, 'home'), API_CONTEXT_OFF: '0', API_FRICTION_OFF: '1', SANNR_TELEMETRY: '0', DO_NOT_TRACK: '1', ...extraEnv });
  // A budget of undefined runs at the product's default.
  const childEnv = budget => Object.fromEntries(Object.entries({ ...env, API_BUDGET: budget })
    .filter(([, value]) => value !== undefined));
  const run = async (program, budget, timeout = 20000) => {
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e',
      `const { apiRequest } = await import(${JSON.stringify(client)}); ${program}`],
    { cwd: root, env: childEnv(budget), encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
    return JSON.parse(stdout);
  };
  const request = (args, budget) => run(`process.stdout.write(JSON.stringify(await apiRequest(${JSON.stringify(args)})));`, budget);
  const cli = async (args, budget) => {
    try {
      const { stdout } = await execute(process.execPath, [CLI, ...args], { cwd: root, env: childEnv(budget), encoding: 'utf8', timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
      return { code: 0, stdout };
    } catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
  };
  return { root, origin, run, request, cli, store: fixtureContextFile(root, 'fixture') };
}

const labels = known => known.note_projection?.reviews ?? known.note_projection?.records?.map(row => row.review.label);
const BUDGETS = ['100', '400', undefined, '8000'];

function assertNotesWhole(result, label) {
  assert.deepEqual(result.known?.notes, [...FACTS, ...LESSONS], `${label}: ${JSON.stringify(result.known)}`);
  assert.equal(result.known.stack_facts.shown, 4, label);
  assert.equal(result.known.stack_facts.total, 4, label);
  assert.equal(result.known.withheld?.notes, undefined, label);
  assert.deepEqual(labels(result.known), Array(10).fill('unreviewed'), `${label}: each note keeps its review label`);
}
// T2 and R4: the envelope without the notes is within the budget, or names
// budget_min; that minimum, used as the budget, gives an answer without one.
async function assertBounded(f, args, result, budget, label) {
  const limit = Number(budget ?? 800);
  if (result.budget_min) {
    assert.ok(budgetTokens(result) <= result.budget_min, `${label}: measures ${budgetTokens(result)} over its own budget_min ${result.budget_min}`);
    const again = await f.request(args, String(result.budget_min));
    assert.equal(again.budget_min, undefined, `${label}: at API_BUDGET=${result.budget_min} the same request still reports budget_min ${again.budget_min}`);
    assert.ok(budgetTokens(again) <= result.budget_min);
  } else assert.ok(budgetTokens(result) <= limit, `${label}: measures ${budgetTokens(result)} tokens over ${limit}`);
}

test('T1/T2: a large passing read delivers the same notes at every budget and keeps the response bounded', async t => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: `row-${i}`, name: `widget ${i}`, padding: 'x'.repeat(60) }));
  const f = await fixture(t, (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(rows)); });
  const args = { path: '/items/42', capture_context: false };
  for (const budget of BUDGETS) {
    const result = await f.request(args, budget);
    assert.equal(result.status, 200);
    assertNotesWhole(result, `budget ${budget ?? 'default'}`);
    await assertBounded(f, args, result, budget, `budget ${budget ?? 'default'}`);
  }
});

test('T1/T2: a failing call with a 39 KB JSON error body delivers the same notes at every budget', async t => {
  const body = JSON.stringify({ error: { code: 'insufficient_scope', type: 'invalid_request_error', message: 'The account lacks the reporting scope.' },
    details: Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`field_${i}`, `value ${i} rejected by upstream validation ${'x'.repeat(40)}`])) });
  assert.ok(body.length > 38000 && body.length < 41000, `${body.length}`);
  const f = await fixture(t, (_req, res) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(body); });
  const args = { path: '/items/42', capture_context: false };
  for (const budget of BUDGETS) {
    const result = await f.request(args, budget);
    assert.equal(result.status, 400);
    assert.equal(result.provider_error.code, 'insufficient_scope');
    assertNotesWhole(result, `budget ${budget ?? 'default'}`);
    await assertBounded(f, args, result, budget, `budget ${budget ?? 'default'}`);
  }
});

test('T1/T2: a text/plain body over the budget delivers the same notes at every budget', async t => {
  const body = 'Upstream says the account lacks the reporting scope.\n'.repeat(800);
  const f = await fixture(t, (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(body); });
  const args = { path: '/items/42', capture_context: false };
  for (const budget of BUDGETS) {
    const result = await f.request(args, budget);
    assert.equal(result.status, 200);
    assert.ok(result.data === null || (typeof result.data === 'string' && result.data.length < body.length));
    assertNotesWhole(result, `budget ${budget ?? 'default'}`);
    await assertBounded(f, args, result, budget, `budget ${budget ?? 'default'}`);
  }
});

test('T3: the same request six times at the default budget delivers the same notes every time', async t => {
  // Nine longer lessons and a failing call whose context is captured each
  // time, so the saved observations grow from one request to the next.
  const lessons = Array.from({ length: 9 }, (_, n) =>
    `Lesson ${n}: ${'the reporting scope is required for this call and the dashboard shows it. '.repeat(2)}marker-lesson-${n}`);
  const f = await fixture(t, (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'bad', message: 'Rejected.' }, details: Array.from({ length: 12 }, (_, i) => `detail ${i} ${'q'.repeat(60)}`) }));
  }, { lessons });
  const seen = [];
  for (let i = 0; i < 6; i++) {
    const result = await f.request({ path: '/items/42' });
    assert.equal(result.status, 400);
    assert.deepEqual(result.known.notes, [...FACTS, ...lessons], `request ${i + 1}: ${JSON.stringify(result.known.withheld)}`);
    assert.equal(labels(result.known).length, 13);
    seen.push(JSON.stringify([result.known.notes, labels(result.known), result.known.stack_facts]));
  }
  assert.equal(new Set(seen).size, 1, 'every request delivered the same notes, labels and receipt');
});

test('T8: a stored note of 20,000 characters is delivered as its first 8,192 with a named cut, show prints all of it, and its history state is unchanged', async t => {
  const long = `${'Long stored lesson about the reporting scope. '.repeat(435)}marker-long-end`;
  assert.ok(long.length > 20000 - 100 && long.length < 20100, `${long.length}`);
  const ok = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"42"}'); };
  // A hand-edited file: the long note was never written through the product,
  // and its baseline (as an older build could have recorded it) is kept.
  const f = await fixture(t, ok, { facts: [], lessons: ['A short lesson. marker-short', long] });
  const before = readFileSync(f.store, 'utf8');
  const state = inspectNoteHistory(JSON.parse(before).operations['GET /items/{id}']).state;
  for (const budget of ['100', undefined]) {
    const result = await f.request({ path: '/items/42', capture_context: false }, budget);
    assert.equal(result.status, 200);
    assert.equal(result.ok, true);
    const [short, cut] = result.known.notes;
    assert.equal(short, 'A short lesson. marker-short');
    // A10: the text kept and the cut line together are at most 8,192 characters.
    assert.ok(cut.length <= NOTE_TEXT_MAX, `${cut.length} characters delivered`);
    const kept = cut.slice(0, cut.indexOf('\n[NOTE_CUT:'));
    assert.ok(kept.length > 7000 && long.startsWith(kept), 'the first characters are delivered as stored');
    assert.ok(!cut.includes('marker-long-end'));
    assert.equal(cut.slice(kept.length), `\n[NOTE_CUT: this note is longer than 8192 characters and only its first ${kept.length} are shown. Read all of it with ${cut.match(/Read all of it with (.*)\.\]$/u)[1]}.]`);
    assert.match(cut, /Read all of it with .* show "GET \/items\/\{id\}"\.\]$/u);
    assert.equal(result.known.note_history, undefined, `history state ${state} needs no warning`);
  }
  assert.equal(state, 'healthy');
  const shown = await f.cli(['show', 'GET /items/{id}', '--stack', 'fixture', '--json']);
  assert.equal(shown.code, 0, shown.stderr);
  const value = JSON.parse(shown.stdout);
  assert.ok(value.active_notes.includes(long), 'show prints the whole stored note');
  assert.equal(readFileSync(f.store, 'utf8'), before, 'reading changed nothing on disk');
});

test('T9: the emptiest repository answers with no known at budget 100 and at the default', async t => {
  const root = mkdtempSync(join(tmpdir(), 'notes-out-of-budget-empty-'));
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ items: Array.from({ length: 50 }, (_, i) => ({ i, pad: 'z'.repeat(30) })) })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(API_|SANNR_)/.test(key)) delete env[key];
  Object.assign(env, { [HOME_ENV_NAME]: join(root, 'home'), API_FRICTION_OFF: '1', SANNR_TELEMETRY: '0', DO_NOT_TRACK: '1' });
  // Nothing set up: no stack, no knowledge file; only API_BASE_URL names the host.
  env.API_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  const url = '/things';
  const run = async budget => JSON.parse((await execute(process.execPath, ['--input-type=module', '-e',
    `const { apiRequest } = await import(${JSON.stringify(client)}); process.stdout.write(JSON.stringify(await apiRequest({ path: ${JSON.stringify(url)} })));`],
  { cwd: root, env: budget ? { ...env, API_BUDGET: budget } : env, encoding: 'utf8', timeout: 20000 })).stdout);
  for (const budget of ['100', undefined]) {
    const result = await run(budget);
    assert.equal(result.status, 200);
    // The same answer the starting head gives (compared run by run when this
    // test was written): no known, the body summarized, no budget_min.
    assert.equal(result.known, null);
    assert.equal(result.mode, 'summary');
    assert.equal(result.discovery.count, 50);
    assert.equal(result.budget_min, undefined);
    if (budget === '100') {
      assert.equal(result.data, null);
      assert.match(result.discovery.shape, /^omitted/u);
    } else {
      assert.equal(result.data.length, 2);
      assert.equal(result.discovery.truncated, '48 more items omitted');
    }
  }
});

// T7: the bound at writing, at the storage layer every path shares.
function storeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'notes-bound-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, CONTEXT_FILE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ v: 0, api: { name: 'Fixture', contract: null, contract_digest: null }, operations: {} }));
  return { root, file, raw: () => readFileSync(file, 'utf8') };
}
const stamp = { by: 'fixture-author', at: '2026-11-30' };

test('T7: the shared note writer refuses an operation note or stack fact over 8,192 characters and saves nothing', t => {
  const f = storeFixture(t);
  const before = f.raw();
  for (const key of [{ kind: 'operation', op: 'GET /items' }, { kind: 'stack' }]) {
    assert.throws(() => saveContextNote(f.root, loadContextSnapshot(f.root), { key, note: 'n'.repeat(NOTE_TEXT_MAX + 1), stamp }),
      { code: 'NOTE_TOO_LONG' }, JSON.stringify(key));
    assert.equal(f.raw(), before, 'nothing was saved');
  }
  // The limit itself is accepted, and a correction over it is refused.
  const saved = saveContextNote(f.root, loadContextSnapshot(f.root), { key: { kind: 'operation', op: 'GET /items' }, note: 'n'.repeat(NOTE_TEXT_MAX), stamp });
  assert.equal(saved.unchanged, false);
  const after = f.raw();
  assert.throws(() => saveContextNote(f.root, loadContextSnapshot(f.root), { key: { kind: 'operation', op: 'GET /items' },
    note: 'c'.repeat(NOTE_TEXT_MAX + 1), stamp, relation: { supersedes: saved.note_id } }), { code: 'NOTE_TOO_LONG' });
  assert.equal(f.raw(), after);
});

test('T7: the import writer (openContextNoteBatch) refuses a note over 8,192 characters before it changes anything', t => {
  const f = storeFixture(t);
  const ctx = JSON.parse(f.raw());
  const batch = openContextNoteBatch(ctx, { kind: 'operation', op: 'GET /items' });
  assert.throws(() => batch.apply({ note: 'i'.repeat(NOTE_TEXT_MAX + 1), stamp }), { code: 'NOTE_TOO_LONG' });
  assert.equal(batch.finish(), 0);
  assert.deepEqual(ctx.operations, {});
});

test('T7: an account fact over 8,192 characters is refused before any file or folder is created', async t => {
  const root = mkdtempSync(join(tmpdir(), 'notes-bound-account-')), previous = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith('API_')) delete process.env[key];
  process.env[HOME_ENV_NAME] = join(root, 'machine'); process.env.NOTES_BOUND_FIXTURE_TOKEN = 'synthetic-bound-value';
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]; Object.assign(process.env, previous); rmSync(root, { recursive: true, force: true }); });
  createFixtureStack(root, { name: 'one', baseUrl: 'https://example.test', environments: { local: { baseUrl: 'https://example.test', auth: 'bearer:NOTES_BOUND_FIXTURE_TOKEN' } } });
  writeFileSync(fixtureContextFile(root, 'one'), JSON.stringify({ v: 0, operations: {} }));
  const files = dir => readdirSync(dir, { withFileTypes: true, recursive: true }).filter(e => e.isFile()).map(e => join(e.parentPath ?? e.path, e.name)).sort();
  const before = files(root);
  const { writeAccountFact } = await import('../lib/account-facts.mjs');
  assert.throws(() => writeAccountFact(root, { scope: resolveStack(root, { stack: 'one', environment: 'local' }), text: 'a'.repeat(NOTE_TEXT_MAX + 1), stamp }),
    { code: 'NOTE_TOO_LONG' });
  assert.deepEqual(files(root), before, 'nothing was created');
  assert.equal(existsSync(join(root, 'machine')), false);
});

test('T7: the CLI refuses an over-long operation note, stack fact, account fact and correction by name, saving nothing', async t => {
  const f = await fixture(t, (_req, res) => res.end('{}'), { facts: ['A fact. marker-cli-fact'], lessons: ['A lesson. marker-cli-lesson'] });
  const before = readFileSync(f.store, 'utf8');
  const long = 'l'.repeat(NOTE_TEXT_MAX + 1);
  const id = JSON.parse((await f.cli(['show', 'GET /items/{id}', '--stack', 'fixture', '--json'])).stdout).note_projection.records[0].id;
  for (const args of [
    ['note', '--stack', 'fixture', 'GET /items/{id}', long, '--alongside', '--json'],
    ['note', '--stack', 'fixture', '--scope', 'stack', long, '--alongside', '--json'],
    ['note', '--stack', 'fixture', '--scope', 'account', long, '--json'],
    ['note', '--stack', 'fixture', 'GET /items/{id}', long, '--supersedes', id, '--json'],
  ]) {
    const out = await f.cli(args);
    assert.notEqual(out.code, 0, args.join(' '));
    assert.match(`${out.stdout}${out.stderr}`, /NOTE_TOO_LONG/u, args.join(' '));
    assert.equal(readFileSync(f.store, 'utf8'), before, `${args.slice(0, 5).join(' ')}: nothing was saved`);
  }
});

test('T7: a retirement whose text is over the limit is refused and saves nothing', async t => {
  const f = await fixture(t, (_req, res) => res.end('{}'), { facts: [], lessons: ['A lesson to retire. marker-retire'] });
  const before = readFileSync(f.store, 'utf8');
  const id = JSON.parse((await f.cli(['show', 'GET /items/{id}', '--stack', 'fixture', '--json'])).stdout).note_projection.records[0].id;
  const { retireNote } = await import('../lib/note-review-actions.mjs');
  assert.throws(() => retireNote(f.root, { stack: 'fixture', operation: 'GET /items/{id}', retires: id, reason: 'other', text: 'r'.repeat(NOTE_TEXT_MAX + 1) }),
    error => ['NOTE_REVIEW_TEXT_INVALID', 'NOTE_TOO_LONG'].includes(error.code));
  assert.equal(readFileSync(f.store, 'utf8'), before);
});

test('T7: a stack fact saved through api_context_record keeps its 1,000-character limit', async t => {
  const f = await fixture(t, (_req, res) => res.end('{}'), { facts: [], lessons: ['A lesson.'] });
  const before = readFileSync(f.store, 'utf8');
  const { recordGraphContext } = await import('../lib/graph-record.mjs');
  assert.throws(() => recordGraphContext(f.root, { scope: 'stack', stack: 'fixture', note: 's'.repeat(1001) }), { code: 'GRAPH_RECORD_INVALID' });
  assert.equal(readFileSync(f.store, 'utf8'), before);
});

// A1: the cut of a stored over-long note is taken on the text the reader is
// given (scrubbed with the configured credentials) and never inside a mask.
// The obviously fake credential is moved across the cut one position at a
// time, from ending 40 before it to starting 2 after it. Since A10 the cut
// falls before 8,192 (the cut line fits inside the limit), so the run first
// finds where it falls for this note and sweeps around that.
const PLANTED = 'FAKEBEARER-abcdef0123456789-ZYXWVUTSRQ';
const leaks = text => { for (let k = 4; k <= PLANTED.length; k++) {
  if (text.includes(PLANTED.slice(0, k)) || text.includes(PLANTED.slice(-k))) return PLANTED.slice(0, k); } return null; };
for (const kind of ['operation note', 'stack fact']) {
  test(`A1: a configured credential swept across the cut of a stored over-long ${kind} never shows in part`, async t => {
    const ok = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"42"}'); };
    const f = await fixture(t, ok, { auth: 'bearer:NOTES_SWEEP_TOKEN', extraEnv: { NOTES_SWEEP_TOKEN: PLANTED } });
    const history = new URL('../lib/note-history.mjs', import.meta.url).href;
    const results = await f.run(`
      const { baselineNoteHistory } = await import(${JSON.stringify(history)});
      const fs = await import('node:fs');
      const h = notes => baselineNoteHistory({ notes, notes_provenance: notes.map(() => ({ by: 'fixture', at: '2026-11-30' })), notes_superseded: notes.map(() => null) });
      const out = [];
      const store = async note => {
        const ctx = ${kind === 'stack fact'
          ? `{ v: 0, api: {}, stack_facts: h([note]), operations: { 'GET /items/{id}': h(['A short lesson.']) } }`
          : `{ v: 0, api: {}, operations: { 'GET /items/{id}': h([note]) } }`};
        fs.writeFileSync(${JSON.stringify(f.store)} + '.next', JSON.stringify(ctx));
        fs.renameSync(${JSON.stringify(f.store)} + '.next', ${JSON.stringify(f.store)});
        return apiRequest({ path: '/items/42', capture_context: false });
      };
      const plain = (await store('.'.repeat(12000 + ${PLANTED.length}))).known.notes.find(note => note.includes('[NOTE_CUT:'));
      const cutAt = plain.indexOf('\\n[NOTE_CUT:');
      for (let at = cutAt - ${PLANTED.length} - 40; at <= cutAt + 2; at++) {
        const note = '.'.repeat(at) + ${JSON.stringify(PLANTED)} + '.'.repeat(12000 - at);
        const r = await store(note);
        out.push({ at, cutAt, status: r.status, notes: r.known?.notes ?? null, text: JSON.stringify(r) });
      }
      process.stdout.write(JSON.stringify(out));`, undefined, 120000);
    assert.equal(results.length, PLANTED.length + 43);
    assert.ok(results[0].cutAt > 7000 && results[0].cutAt < NOTE_TEXT_MAX, `the cut falls at ${results[0].cutAt}`);
    for (const { at, status, notes, text } of results) {
      assert.equal(status, 200, `start ${at}`);
      assert.ok(notes?.some(note => note.includes('[NOTE_CUT:')), `start ${at}: the stored note is delivered cut: ${JSON.stringify(notes)?.slice(0, 200)}`);
      assert.ok(notes.every(note => note.length <= NOTE_TEXT_MAX), `start ${at}`);
      assert.equal(leaks(text), null, `start ${at}: part of the configured credential appears`);
    }
  });
}

// A1 for account facts. A fact whose text holds the configured credential is
// refused at writing and left out at reading (lib/account-facts.mjs), so the
// request path cannot deliver one; the shared cut is swept here directly on a
// scrubbed envelope, with the scrub's mask moved across the limit.
test('A1: the shared cut never divides a credential mask in an account fact, an operation note or a stack fact', async () => {
  const { cutDeliveredNotes, cutNoteText } = await import('../lib/note-bound.mjs');
  const masks = ['[redacted]', `[withheld: secret; salted-sha256:${'0'.repeat(64)}]`];
  // Where the cut falls for each show command used below, swept around.
  const cuts = ['sannr show "GET /items/{id}"', 'show --stack s', 'show --scope account']
    .map(command => cutNoteText('.'.repeat(12000), command).indexOf('\n[NOTE_CUT:'));
  for (const mask of masks) for (let at = Math.min(...cuts) - mask.length - 40; at <= Math.max(...cuts) + 2; at++) {
    const text = `${'.'.repeat(at)}${mask}${'.'.repeat(12000 - at)}`;
    const envelope = { known: { op: 'GET /items/{id}', stack_facts: { total: 1, shown: 1, omitted: 0, show_command: 'show --stack s' },
      notes: [text, text], account_facts: { records: [{ id: 'x', text }], show_command: 'show --scope account' } } };
    cutDeliveredNotes(envelope);
    for (const delivered of [...envelope.known.notes, envelope.known.account_facts.records[0].text]) {
      const shown = delivered.slice(0, delivered.indexOf('\n[NOTE_CUT:'));
      assert.ok(delivered.includes('\n[NOTE_CUT:'), `start ${at}`);
      assert.ok(delivered.length <= NOTE_TEXT_MAX);
      for (let k = 1; k < mask.length; k++)
        assert.ok(!shown.endsWith(mask.slice(0, k)), `start ${at}: the cut divided a mask after ${k} characters`);
    }
    // A second pass leaves the cut note as it is.
    const again = JSON.stringify(cutDeliveredNotes(structuredClone(envelope)));
    assert.equal(again, JSON.stringify(envelope));
  }
});

// A5 and A8: notes that learn generates are bounded by construction. The
// base URL and a redirect's paths are shown up to a fixed length with a mark
// that they were shortened, so learn never meets the write check; the check
// stays behind them for any other caller.
test('A8: learn-generated notes with very long parts are shortened inside the limit, and parts that fit are unchanged', async () => {
  const { recordReachabilityFailure, recordLearnFailure, mergeVerifiedEntry, learnFromResponse } = await import('../lib/context.mjs');
  const entry = { notes: [], notes_provenance: [], notes_superseded: [] };
  const learnStamp = { by: 'fixture', at: '2026-11-30' };
  const long = `/${'p'.repeat(20000)}`;
  const reach = recordReachabilityFailure(entry, { base: `http://127.0.0.1${long}`, detail: 'ECONNREFUSED', stamp: learnStamp });
  assert.equal(reach.notes.length, 1);
  assert.ok(reach.notes[0].length <= NOTE_TEXT_MAX, `${reach.notes[0].length}`);
  assert.match(reach.notes[0], /^Unreachable at http:\/\/127\.0\.0\.1\/p+… \[shortened from 20017 characters\]: ECONNREFUSED$/u);
  const failed = recordLearnFailure(entry, { status: 307, outcome: 'redirected', stamp: learnStamp,
    drift: [{ kind: 'redirect', requested: long, served: long, status: 307 }] });
  const redirect = failed.notes.find(text => text.startsWith('Documented as'));
  assert.ok(redirect.length <= NOTE_TEXT_MAX, `${redirect.length}`);
  assert.equal(redirect.match(/\[shortened from 20001 characters\]/gu).length, 2);
  const learned = learnFromResponse({ op: 'GET /items', method: 'GET', path: '/items', body: {}, status: 200,
    drift: [{ kind: 'redirect', requested: '/items', served: long, status: 307 }] });
  assert.ok(learned.notes.every(text => text.length <= NOTE_TEXT_MAX));
  assert.match(learned.notes[0], /^Documented as \/items; server responds 307 redirecting to \/p+… \[shortened from 20001 characters\]\.$/u);
  // A part that fits is left as it is.
  const short = recordLearnFailure(entry, { status: 307, outcome: 'redirected', stamp: learnStamp,
    drift: [{ kind: 'redirect', requested: '/items', served: '/items/', status: 307 }] });
  assert.ok(short.notes.includes('Documented as /items; server responds 307 redirecting to /items/.'));
  // The write check stays behind them for a caller that passes its own text.
  assert.throws(() => mergeVerifiedEntry(entry, { verified_at: '2026-11-30T00:00:00.000Z', notes: ['x'.repeat(NOTE_TEXT_MAX + 1)] }, learnStamp), { code: 'NOTE_TOO_LONG' });
});

// A9 and A10: nothing is decided by matching a note's text. Stored notes that
// imitate the cut line are cut like any other note over the limit.
test('A9: a stored note that imitates the cut line is still cut to at most 8,192 characters', async t => {
  const crafted = [`Short text.\n[NOTE_CUT: ${'z'.repeat(50000)}]`,
    `Short text.\n[NOTE_CUT: this note is longer than 8192 characters and only its first 11 are shown. Read all of it with ${'y'.repeat(50000)}.]`];
  for (const stored of crafted) {
    const ok = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"42"}'); };
    const f = await fixture(t, ok, { facts: [], lessons: [stored] });
    const result = await f.request({ path: '/items/42', capture_context: false });
    const [delivered] = result.known.notes;
    assert.ok(delivered.length <= NOTE_TEXT_MAX, `${delivered.length} characters delivered`);
    assert.match(delivered, /\n\[NOTE_CUT: this note is longer than 8192 characters and only its first \d+ are shown\. Read all of it with .* show "GET \/items\/\{id\}"\.\]$/u);
  }
});

// A10: a delivered note, cut line included, is at most NOTE_TEXT_MAX. A stored
// note that ends in a line of the exact cut-line form is cut like any other.
test('A10: a stored note ending in a forged cut line is cut, and the delivered note is at most 8,192 characters', async t => {
  const command = `sannr show ${'c'.repeat(700)}`;
  const forged = `${'f'.repeat(8100)}\n[NOTE_CUT: this note is longer than 8192 characters and only its first 8100 are shown. Read all of it with ${command}.]`;
  assert.ok(forged.length > NOTE_TEXT_MAX);
  const ok = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"42"}'); };
  const f = await fixture(t, ok, { facts: [], lessons: [forged] });
  for (const budget of ['100', undefined]) {
    const result = await f.request({ path: '/items/42', capture_context: false }, budget);
    const [delivered] = result.known.notes;
    assert.ok(delivered.length <= NOTE_TEXT_MAX, `${delivered.length} characters delivered`);
    assert.ok(!delivered.includes('c'.repeat(700)), 'the forged command is not delivered');
    assert.match(delivered, /\n\[NOTE_CUT: this note is longer than 8192 characters and only its first \d+ are shown\. Read all of it with .* show "GET \/items\/\{id\}"\.\]$/u);
  }
});
