import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME_ENV_NAME, TOOL_NAME } from '../lib/brand.mjs';
import { LAYOUT } from '../lib/layout.mjs';
import { createMcpSession } from '../lib/mcp-transport.mjs';
import { createFixtureStack, fixtureContextFile } from './helpers/stack-fixture.mjs';
import { baselineNoteHistory } from '../lib/note-history.mjs';
import { budgetTokens } from '../lib/budget-measure.mjs';

// No count limit on saved facts (brief of November 30, 2026, Part A): a
// request delivers every stack fact that applies, on every path, and a held
// write shows the same facts its digest covers. Every request goes to a
// loopback server that counts what reaches it.
const CLI = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));
const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));

const fact = n => `Stack fact ${n}: every endpoint on this stack needs the tenant header. marker-fact-${n}`;
const facts = count => Array.from({ length: count }, (_, n) => fact(n + 1));
const LESSON = 'The write answers 201 with the new id. marker-lesson-write';
const history = (notes, provenance = () => ({})) => baselineNoteHistory({ notes,
  notes_provenance: notes.map((_, n) => ({ by: 'fixture', at: '2026-11-30', ...provenance(n) })), notes_superseded: notes.map(() => null) });
const factMarkers = value => [...new Set(JSON.stringify(value ?? null).match(/marker-fact-\d+/gu) ?? [])]
  .map(marker => Number(marker.slice('marker-fact-'.length))).sort((a, b) => a - b);
const upTo = count => Array.from({ length: count }, (_, n) => n + 1);

async function fixture(t, { count = 7, stackFacts, handler, operations } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'no-fact-count-limit-')));
  const seen = [];
  const server = createServer(async (request, response) => {
    let text = ''; for await (const chunk of request) text += chunk;
    seen.push(`${request.method} ${request.url}`);
    if (handler) return handler(request, response, text);
    response.setHeader('content-type', 'application/json');
    if (request.url.endsWith('/rpc')) return response.end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(text).id, result: { ready: true } }));
    if (request.url.endsWith('/graphql')) return response.end(JSON.stringify({ data: { item: { id: '1' } } }));
    if (request.method === 'POST') response.statusCode = 201;
    response.end(JSON.stringify({ id: '1' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, 'home'));
  const route = { responses: { 200: { description: 'Synthetic' } } };
  writeFileSync(join(root, 'openapi.json'), JSON.stringify({ openapi: '3.0.3', info: { title: 'Fixture', version: '1' }, paths: {
    '/write': { post: route }, '/other': { post: route }, '/items/{id}': { get: route } } }));
  createFixtureStack(root, { name: 'fixture', baseUrl: origin, contract: 'openapi.json' });
  writeFileSync(join(root, LAYOUT.directory, 'defaults.json'), JSON.stringify({ default_stack: 'fixture' }));
  writeFileSync(fixtureContextFile(root, 'fixture'), JSON.stringify({ v: 0, api: {},
    stack_facts: stackFacts ?? history(facts(count)), operations: operations ?? { 'POST /write': history([LESSON]) } }));
  const env = { PATH: process.env.PATH, HOME: join(root, 'home'), [HOME_ENV_NAME]: join(root, 'machine'), API_CONTEXT_DIR: root,
    API_EVIDENCE: join(root, 'evidence'), API_USAGE_LOG: join(root, 'usage.jsonl'), API_FRICTION_OFF: '1', NO_COLOR: '1',
    SANNR_TELEMETRY: '0', DO_NOT_TRACK: '1', API_ALLOW_WRITES: '1' };
  // A budget of undefined runs at the product's default.
  const childEnv = budget => Object.fromEntries(Object.entries({ ...env, API_BUDGET: budget }).filter(([, value]) => value !== undefined));
  async function cli(args, budget) {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: root, env: childEnv(budget), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
    const [code] = await once(child, 'close');
    let value; try { value = JSON.parse(stdout); } catch { try { value = JSON.parse(stderr.split('\n---')[0]); } catch { /* not JSON */ } }
    return { code, stdout, stderr, value };
  }
  const sessions = new Map();
  async function mcp(budget, name, args) {
    let session = sessions.get(budget ?? 'default');
    if (!session) {
      session = createMcpSession({ command: process.execPath, args: [SERVER], cwd: root, env: childEnv(budget), timeoutMs: 30000 });
      sessions.set(budget ?? 'default', session);
      t.after(() => session.close());
      await session.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'no-fact-count-limit', version: '1' } });
      await session.notify('notifications/initialized');
    }
    const reply = await session.request('tools/call', { name, arguments: args });
    return JSON.parse(reply.result.content[0].text);
  }
  const request = (args, budget) => mcp(budget, TOOL_NAME, { stack: 'fixture', ...args });
  const addFact = async n => {
    const out = await cli(['note', '--stack', 'fixture', '--scope', 'stack', fact(n), '--alongside', '--json']);
    assert.equal(out.code, 0, out.stdout + out.stderr);
  };
  return { root, origin, cli, mcp, request, addFact, counted: () => seen.splice(0), store: fixtureContextFile(root, 'fixture') };
}

function assertEveryFact(known, count, label) {
  assert.deepEqual(factMarkers(known?.notes), upTo(count), `${label}: ${JSON.stringify(known?.stack_facts)}`);
  // The facts arrive first, in the ranking's order (newest first among equals).
  assert.deepEqual(factMarkers(known.notes.slice(0, count)), upTo(count), `${label}: the facts arrive first`);
  assert.equal(known.stack_facts.total, count, label);
  assert.equal(known.stack_facts.shown, count, label);
  assert.equal(known.stack_facts.omitted, 0, label);
  assert.equal(known.stack_facts.show_command.endsWith('show --stack fixture'), true, label);
}
// L6: the response is still bounded, and budget_min, where present, round-trips.
async function assertBounded(f, args, result, budget, label) {
  if (budget === undefined) return;
  if (result.budget_min) {
    assert.ok(budgetTokens(result) <= result.budget_min, `${label}: over its own budget_min`);
    const again = await f.request(args, String(result.budget_min));
    assert.equal(again.budget_min, undefined, `${label}: budget_min ${result.budget_min} did not round-trip`);
  } else assert.ok(budgetTokens(result) <= Number(budget), `${label}: measures ${budgetTokens(result)} over ${budget}`);
}

const BODIES = {
  'a passing read': (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: `row-${i}`, padding: 'x'.repeat(60) })))); },
  'a failing call': (_req, res) => { res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'insufficient_scope', message: 'The account lacks the scope.' }, details: Array.from({ length: 200 }, (_, i) => `detail ${i} ${'q'.repeat(60)}`) })); },
  'a text body': (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('Upstream text body line.\n'.repeat(800)); },
};
for (const count of [7, 50]) for (const [kind, handler] of Object.entries(BODIES)) {
  test(`LT1: ${count} stack facts are all delivered in known on ${kind}, at API_BUDGET 100 and unset`, async t => {
    const f = await fixture(t, { count, handler });
    const args = { path: '/items/42', capture_context: false };
    for (const budget of ['100', undefined]) {
      const result = await f.request(args, budget);
      assert.equal(result.status, kind === 'a failing call' ? 400 : 200, JSON.stringify(result.error));
      assertEveryFact(result.known, count, `${kind} at ${budget ?? 'default'}`);
      // L5: equal grades and dates keep the stored order.
      assert.deepEqual(result.known.notes.slice(0, count), facts(count));
      await assertBounded(f, args, result, budget, `${kind} at ${budget ?? 'default'}`);
    }
  });
}

// L2: the refusal shows the facts the digest covers; an eighth fact moves
// both together, and each digest sends only while it is current.
async function checkHeldSingle(f, held, count, label) {
  assert.equal(held.error?.code, 'WRITE_HELD_FOR_NOTES', `${label}: ${JSON.stringify(held.error)}`);
  assertEveryFact(held.known, count, label);
  assert.equal(held.error.details.stack_facts, count, `${label}: the digest covers the facts shown`);
  assert.match(held.error.details.notes_digest, /^notes:v1:[a-f0-9]{16}:[a-f0-9]{64}$/u);
  return held.error.details.notes_digest;
}
test('LT2: a held single write shows every fact its digest covers, with 7 facts and after an 8th, through MCP and the CLI', async t => {
  const f = await fixture(t, { count: 7 });
  const args = { method: 'POST', path: '/write', body: { title: 'x' } };
  const cliArgs = digest => ['request', 'POST', '/write', '--stack', 'fixture', '--body', '{"title":"x"}', ...(digest ? ['--notes-digest', digest] : [])];
  const first = await checkHeldSingle(f, await f.request(args), 7, 'MCP, 7 facts');
  const firstCli = await checkHeldSingle(f, (await f.cli(cliArgs())).value, 7, 'CLI, 7 facts');
  assert.equal(firstCli, first, 'one digest for the same knowledge on both surfaces');
  assert.deepEqual(f.counted(), []);
  await f.addFact(8);
  const second = await checkHeldSingle(f, await f.request(args), 8, 'MCP, 8 facts');
  assert.notEqual(second, first);
  assert.equal(await checkHeldSingle(f, (await f.cli(cliArgs())).value, 8, 'CLI, 8 facts'), second);
  assert.equal((await f.request({ ...args, notes_digest: first })).error?.code, 'NOTES_DIGEST_STALE');
  assert.equal((await f.cli(cliArgs(first))).value?.error?.code, 'NOTES_DIGEST_STALE');
  assert.deepEqual(f.counted(), [], 'nothing is sent while the digest is stale');
  const sent = await f.request({ ...args, notes_digest: second });
  assert.equal(sent.ok, true, JSON.stringify(sent.error));
  assertEveryFact(sent.known, 8, 'MCP, sent');
  const sentCli = await f.cli(cliArgs(second));
  assert.equal(sentCli.code, 0, sentCli.stdout + sentCli.stderr);
  assertEveryFact(sentCli.value.known, 8, 'CLI, sent');
  assert.deepEqual(f.counted(), ['POST /write', 'POST /write']);
});

test('LT2: a batch with two held steps shows every fact each step\'s digest covers, with 7 facts and after an 8th, through MCP and the CLI', async t => {
  const f = await fixture(t, { count: 7 });
  const steps = digests => [
    { id: 'write', protocol: 'http', method: 'POST', path: '/write', body: { title: 'x' }, ...(digests ? { notes_digest: digests.write } : {}) },
    { id: 'other', protocol: 'http', method: 'POST', path: '/other', body: { title: 'y' }, ...(digests ? { notes_digest: digests.other } : {}) }];
  const viaMcp = digests => f.mcp(undefined, TOOL_NAME, { stack: 'fixture', requests: steps(digests) });
  const input = join(f.root, 'batch.json');
  const viaCli = async digests => { writeFileSync(input, JSON.stringify({ requests: steps(digests) })); return (await f.cli(['protocol', input, '--stack', 'fixture'])).value; };
  // Each step's digest is the one a single held write to its operation gives,
  // whose refusal counts the facts its digest covers.
  const single = async (path, count) => (await f.request({ method: 'POST', path, body: {} })).error.details;
  const check = async (held, count, label) => {
    assert.equal(held?.error?.code, 'WRITE_HELD_FOR_NOTES', `${label}: ${JSON.stringify(held?.error ?? held)}`);
    const rows = held.error.details.held_steps;
    assert.deepEqual(rows.map(row => row.id), ['write', 'other'], label);
    for (const row of rows) {
      assert.match(row.notes_digest ?? '', /^notes:v1:/u, `${label}: ${JSON.stringify(row)}`);
      const known = held.error.details.known[row.notes_digest];
      assertEveryFact(known, count, `${label}, step ${row.id}`);
      const alone = await single(`/${row.id}`, count);
      assert.equal(alone.notes_digest, row.notes_digest, `${label}, step ${row.id}`);
      assert.equal(alone.stack_facts, count, `${label}, step ${row.id}: the digest covers the facts shown`);
    }
    return Object.fromEntries(rows.map(row => [row.id, row.notes_digest]));
  };
  const first = await check(await viaMcp(), 7, 'MCP, 7 facts');
  assert.deepEqual(await check(await viaCli(), 7, 'CLI, 7 facts'), first);
  assert.deepEqual(f.counted(), []);
  await f.addFact(8);
  const second = await check(await viaMcp(), 8, 'MCP, 8 facts');
  assert.deepEqual(await check(await viaCli(), 8, 'CLI, 8 facts'), second);
  for (const id of ['write', 'other']) assert.notEqual(second[id], first[id]);
  assert.equal((await viaMcp(first)).error?.code, 'WRITE_HELD_FOR_NOTES', 'the old digests no longer send');
  assert.deepEqual(f.counted(), []);
  const sent = await viaMcp(second);
  assert.equal(sent.ok, true, JSON.stringify(sent.error ?? sent.results?.map(row => row.error)));
  for (const row of sent.results) assertEveryFact(row.known, 8, `sent step ${row.id}`);
  assert.deepEqual(f.counted(), ['POST /write', 'POST /other']);
});

test('LT4: one GraphQL query and one held JSON-RPC call with 7 stack facts each deliver all 7', async t => {
  const f = await fixture(t, { count: 7 });
  const graphql = await f.request({ protocol: 'graphql', path: '/graphql', graphql: { document: 'query { item { id } }' } });
  assert.equal(graphql.status, 200, JSON.stringify(graphql.error));
  assertEveryFact(graphql.known, 7, 'GraphQL query');
  const rpc = { protocol: 'jsonrpc', path: '/rpc', rpc: { method: 'item.read', id: 'probe' } };
  const held = await f.request(rpc);
  assert.equal(held.error?.code, 'WRITE_HELD_FOR_NOTES', JSON.stringify(held.error));
  assertEveryFact(held.known, 7, 'JSON-RPC held');
  assert.equal(held.error.details.stack_facts, 7);
  const sent = await f.request({ ...rpc, notes_digest: held.error.details.notes_digest });
  assert.equal(sent.status, 200, JSON.stringify(sent.error));
  assertEveryFact(sent.known, 7, 'JSON-RPC sent');
  assert.deepEqual(f.counted(), ['POST /graphql', 'POST /rpc']);
});

test('LT1: a request refused before anything is sent delivers all 7 stack facts', async t => {
  const f = await fixture(t, { count: 7 });
  const out = await f.request({ method: 'GET', path: '/items/1', headers: { authorization: 'Bearer literal-synthetic-value' } }, '100');
  assert.equal(out.mode, 'refused', JSON.stringify(out));
  assertEveryFact(out.known, 7, 'refused before sending');
  assert.deepEqual(f.counted(), []);
});

// LT5: a changed or invalid history still withholds every fact, as on the
// starting head, with the same receipt.
for (const [state, edit] of [
  ['invalid', ctx => { ctx.stack_facts.notes_provenance[0].operations = 'GET /items/{id}'; }],
  ['changed', ctx => { delete ctx.stack_facts.notes_provenance[0].operations; }],
]) {
  test(`LT5: a stack-fact history that is ${state} withholds all 7 facts with the review receipt`, async t => {
    const restricted = history(facts(7), n => n === 0 ? { operations: ['GET /items/{id}'] } : {});
    const f = await fixture(t, { stackFacts: restricted });
    const ctx = JSON.parse(readFileSync(f.store, 'utf8')); edit(ctx); writeFileSync(f.store, JSON.stringify(ctx));
    for (const budget of ['100', undefined]) {
      const result = await f.request({ path: '/items/42', capture_context: false }, budget);
      assert.equal(result.status, 200);
      assert.deepEqual(factMarkers(result.known), [], `${state}: no fact text is delivered`);
      assert.deepEqual(result.known.stack_facts, { total: 7, shown: 0, omitted: 7, show_command: result.known.stack_facts.show_command,
        history_state: state, reason: 'note-history-review-required' });
      assert.match(result.known.stack_facts.show_command, /show --stack fixture$/u);
    }
  });
}

test('LT6: the emptiest repository answers with no known through MCP at budget 100 and at the default', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'no-fact-count-limit-empty-')));
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ items: Array.from({ length: 50 }, (_, i) => ({ i, pad: 'z'.repeat(30) })) })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  // Nothing set up: no stack, no knowledge file; only API_BASE_URL names the host.
  for (const budget of ['100', undefined]) {
    const env = Object.fromEntries(Object.entries({ PATH: process.env.PATH, HOME: join(root, 'home'), [HOME_ENV_NAME]: join(root, 'machine'),
      API_FRICTION_OFF: '1', SANNR_TELEMETRY: '0', DO_NOT_TRACK: '1', API_BASE_URL: `http://127.0.0.1:${server.address().port}`, API_BUDGET: budget })
      .filter(([, value]) => value !== undefined));
    const session = createMcpSession({ command: process.execPath, args: [SERVER], cwd: root, env, timeoutMs: 30000 });
    t.after(() => session.close());
    await session.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'no-fact-count-limit', version: '1' } });
    await session.notify('notifications/initialized');
    const result = JSON.parse((await session.request('tools/call', { name: TOOL_NAME, arguments: { path: '/things' } })).result.content[0].text);
    assert.equal(result.status, 200, JSON.stringify(result));
    // The same answer the starting head gives: no known, the body summarized, no budget_min.
    assert.equal(result.known, null);
    assert.equal(result.mode, 'summary');
    assert.equal(result.discovery.count, 50);
    assert.equal(result.budget_min, undefined);
  }
});

// Round 2 (L9 to L11): wherever a notes digest is handed out, the same answer
// shows everything the digest covers.
const texts = list => new Set((list ?? []).map(row => typeof row === 'string' ? row : row.text));
// What api_note_context shows: the operation's notes and the stack facts.
const readShows = read => new Set([...texts(read.note_context?.records), ...texts(read.stack_facts?.records)]);
async function readAndHold(f, args = {}) {
  const read = await f.mcp(undefined, 'api_note_context', { operation: 'POST /write', stack: 'fixture', ...args });
  const held = await f.request({ method: 'POST', path: '/write', body: { title: 'x' } });
  assert.equal(held.error?.code, 'WRITE_HELD_FOR_NOTES', JSON.stringify(held.error));
  assert.equal(read.notes_digest, held.error.details.notes_digest, 'the read hands out the held write\'s digest');
  assert.deepEqual([...readShows(read)].sort(), [...texts(held.known.notes)].sort(), 'the read shows what the held write shows');
  assert.equal(read.note_context?.omitted ?? 0, 0);
  assert.equal(read.stack_facts?.omitted ?? 0, 0);
  assert.equal(read.omissions?.notes, undefined);
  return { read, held };
}
const longNote = n => `Long lesson ${n} marker-long-${n}: ${'a long lesson about the write call '.repeat(300)}`.slice(0, 8000).trim();

test('LT7: api_note_context shows all 7 stack facts with the held write\'s digest, then all 12 notes of 8,000 characters at the default and a small max_bytes', async t => {
  const f = await fixture(t, { count: 7 });
  const first = await readAndHold(f);
  assert.equal(first.read.stack_facts.records.length, 7);
  assert.equal(first.held.error.details.stack_facts, 7);
  for (let n = 1; n <= 12; n++) {
    const out = await f.cli(['note', '--stack', 'fixture', 'POST /write', longNote(n), '--alongside', '--json']);
    assert.equal(out.code, 0, out.stdout + out.stderr);
  }
  for (const max_bytes of [undefined, 2000]) {
    const { read, held } = await readAndHold(f, max_bytes ? { max_bytes } : {});
    assert.equal(read.note_context.records.length, 13, `max_bytes ${max_bytes ?? 'default'}`);
    assert.equal(held.error.details.notes, 13);
    for (let n = 1; n <= 12; n++) assert.ok(read.note_context.records.some(row => row.text === longNote(n)), `note ${n} is whole`);
    assert.equal(read.stack_facts.records.length, 7);
  }
  // The digest the read hands out sends the write.
  const { read } = await readAndHold(f);
  const sent = await f.request({ method: 'POST', path: '/write', body: { title: 'x' }, notes_digest: read.notes_digest });
  assert.equal(sent.status, 201, JSON.stringify(sent.error));
});

test('LT7: api_note_context shows all 120 short notes on one operation, as the held write does', async t => {
  const notes = Array.from({ length: 120 }, (_, n) => `Short lesson ${n} about the write call. marker-short-${n}`);
  const f = await fixture(t, { count: 7, operations: { 'POST /write': history(notes) } });
  for (const max_bytes of [undefined, 2000]) {
    const { read, held } = await readAndHold(f, max_bytes ? { max_bytes } : {});
    assert.equal(read.note_context.records.length, 120, `max_bytes ${max_bytes ?? 'default'}`);
    assert.equal(held.error.details.notes, 120);
  }
});

test('LT8: context query shows all 7 stack facts', async t => {
  const f = await fixture(t, { count: 7 });
  const input = join(f.root, 'q.json');
  writeFileSync(input, JSON.stringify({ operation: 'POST /write' }));
  const out = await f.cli(['context', 'query', input, '--stack', 'fixture']);
  assert.equal(out.code, 0, out.stdout + out.stderr);
  assert.equal(out.value.stack_facts.records.length, 7, JSON.stringify(out.value.stack_facts));
  assert.equal(out.value.stack_facts.omitted, 0);
  assert.deepEqual(factMarkers(out.value.stack_facts.records), upTo(7));
});

test('LT9: 25 saved notes on an HTTP operation are all in known, on a read and in a held write', async t => {
  const notes = op => Array.from({ length: 25 }, (_, n) => `Saved note ${n} on ${op}. marker-${op === 'GET' ? 'read' : 'write'}-${n}`);
  const f = await fixture(t, { count: 0, stackFacts: history([]), operations: {
    'GET /items/{id}': history(notes('GET')), 'POST /write': history(notes('POST')) } });
  const read = await f.request({ path: '/items/42', capture_context: false }, '100');
  assert.deepEqual(read.known.notes, notes('GET'));
  const held = await f.request({ method: 'POST', path: '/write', body: {} }, '100');
  assert.equal(held.error?.code, 'WRITE_HELD_FOR_NOTES');
  assert.deepEqual(held.known.notes, notes('POST'));
  assert.equal(held.error.details.notes, 25);
  const sent = await f.request({ method: 'POST', path: '/write', body: {}, notes_digest: held.error.details.notes_digest }, '100');
  assert.equal(sent.status, 201, JSON.stringify(sent.error));
  assert.deepEqual(sent.known.notes, notes('POST'));
});

test('LT9: 25 stack facts on a JSON-RPC call and a GraphQL query are all in known and in the held call', async t => {
  const f = await fixture(t, { count: 25 });
  const rpc = { protocol: 'jsonrpc', path: '/rpc', rpc: { method: 'item.read', id: 'probe' } };
  const held = await f.request(rpc, '100');
  assert.equal(held.error?.code, 'WRITE_HELD_FOR_NOTES', JSON.stringify(held.error));
  assertEveryFact(held.known, 25, 'JSON-RPC held');
  assert.equal(held.error.details.stack_facts, 25);
  // A protocol operation has no read-first route (api_note_context takes
  // METHOD /path only); the held call itself carries the facts and the digest.
  assert.doesNotMatch(held.error.next, /api_note_context/u);
  const sent = await f.request({ ...rpc, notes_digest: held.error.details.notes_digest }, '100');
  assert.equal(sent.status, 200, JSON.stringify(sent.error));
  assertEveryFact(sent.known, 25, 'JSON-RPC sent');
  const graphql = await f.request({ protocol: 'graphql', path: '/graphql', graphql: { document: 'query { item { id } }' } }, '100');
  assertEveryFact(graphql.known, 25, 'GraphQL query');
});

// Round 3 (L12, L15, L16): the read tool shows the hold's own list, or hands
// out no digest.
const OPERATION_NOTES = Array.from({ length: 3 }, (_, n) => `Write lesson ${n + 1}. marker-write-${n + 1}`);
async function damagedReadMatchesHold(f, label) {
  const { read, held } = await readAndHold(f);
  assert.deepEqual([...texts(read.note_context?.records)].sort(), [...OPERATION_NOTES].sort(), `${label}: all saved notes shown`);
  assert.equal(held.error.details.notes, 3);
  assert.ok(read.issues.some(issue => issue.code === 'CONTEXT_INVALID'), `${label}: ${JSON.stringify(read.issues)}`);
  const sent = await f.request({ method: 'POST', path: '/write', body: { title: 'x' }, notes_digest: read.notes_digest });
  assert.equal(sent.status, 201, JSON.stringify(sent.error));
}

test('L12: an observation entry whose identity does not validate hides no saved note from api_note_context', async t => {
  const f = await fixture(t, { count: 2, operations: { 'POST /write': history(OPERATION_NOTES) } });
  const ctx = JSON.parse(readFileSync(f.store, 'utf8'));
  ctx.api_context = { v: 1, operations: { 'not-an-id': { identity: { nonsense: true }, observations: [], omitted_observations: 0 } } };
  writeFileSync(f.store, JSON.stringify(ctx));
  await damagedReadMatchesHold(f, 'damaged identity');
});

test('L12: an over-long observation history for the operation read hides no saved note from api_note_context', async t => {
  const f = await fixture(t, { count: 2, operations: { 'POST /write': history(OPERATION_NOTES) } });
  // A real capture gives the operation a valid entry; it is then made too long by hand.
  const held = await f.request({ method: 'POST', path: '/write', body: { title: 'x' } });
  const sent = await f.request({ method: 'POST', path: '/write', body: { title: 'x' }, notes_digest: held.error.details.notes_digest });
  assert.equal(sent.status, 201, JSON.stringify(sent.error));
  const ctx = JSON.parse(readFileSync(f.store, 'utf8'));
  const [id, entry] = Object.entries(ctx.api_context.operations).find(([, value]) => value.identity.operation === 'POST /write');
  entry.observations = Array.from({ length: 25 }, () => structuredClone(entry.observations[0]));
  ctx.api_context.operations[id] = entry;
  writeFileSync(f.store, JSON.stringify(ctx));
  await damagedReadMatchesHold(f, 'over-long history');
});

test('L12: an answer that cannot show everything its digest covers carries no digest and names why', async t => {
  const f = await fixture(t, { count: 2, operations: { 'POST /write': history(OPERATION_NOTES) } });
  const { readNoteContext } = await import('../lib/note-review-actions.mjs');
  const { notesDigestFor, resolveStoredOperation } = await import('../lib/client.mjs');
  const target = { operation: 'POST /write', stack: 'fixture' };
  const previous = process.env.API_CONTEXT_DIR;
  process.env.API_CONTEXT_DIR = f.root;
  t.after(() => { if (previous === undefined) delete process.env.API_CONTEXT_DIR; else process.env.API_CONTEXT_DIR = previous; });
  const whole = readNoteContext(f.root, target, { notesDigestFor, resolveStoredOperation });
  assert.match(whole.notes_digest ?? '', /^notes:v1:/u, JSON.stringify(whole.notes_digest_withheld));
  // The same answer checked against a list naming one more note than it shows.
  const wider = input => { const resolved = resolveStoredOperation(input);
    return { ...resolved, knowledge: { ...resolved.knowledge, covers: { ...resolved.knowledge.covers,
      notes: [...resolved.knowledge.covers.notes, `sha256:${'0'.repeat(64)}`] } } }; };
  const partial = readNoteContext(f.root, target, { notesDigestFor, resolveStoredOperation: wider });
  assert.equal(partial.notes_digest, undefined);
  assert.equal(partial.notes_digest_withheld.code, 'NOTES_DIGEST_NOT_SHOWN');
  assert.equal(partial.note_context.records.length, 3);
});

test('L15: a secret-shaped saved note is shown by api_note_context as the placeholder a request shows', async t => {
  const secretShaped = ['Write lesson with password', 'synthetic-value-123'].join('=');
  const f = await fixture(t, { count: 2, operations: { 'POST /write': history([...OPERATION_NOTES, secretShaped]) } });
  const { read, held } = await readAndHold(f);
  assert.equal(read.note_context.records.length, 4);
  assert.equal(held.error.details.notes, 4);
  assert.ok(texts(read.note_context.records).has('[withheld: secret-shaped metadata]'));
  assert.ok(!JSON.stringify(read).includes('synthetic-value-123'));
});

test('L16: a stored note of 4,200 emoji is cut without ending on half of a surrogate pair, at most 8,192 in all', async t => {
  for (const note of ['\u{1F600}'.repeat(4200), `a${'\u{1F600}'.repeat(4200)}`]) {
    const f = await fixture(t, { count: 0, stackFacts: history([]), operations: { 'GET /items/{id}': history([note]) } });
    const result = await f.request({ path: '/items/42', capture_context: false });
    const [cut] = result.known.notes;
    assert.ok(cut.length <= 8192, `${cut.length}`);
    const kept = cut.slice(0, cut.indexOf('\n[NOTE_CUT:'));
    const last = kept.charCodeAt(kept.length - 1);
    assert.ok(!(last >= 0xD800 && last <= 0xDBFF), 'no lone high surrogate at the cut');
    assert.ok(note.startsWith(kept));
  }
});
