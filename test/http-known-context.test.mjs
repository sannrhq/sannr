import './helpers/isolated-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync } from './helpers/layout-fixture.mjs';
import { LAYOUT as REPO_LAYOUT } from '../lib/layout.mjs';
import { resolveStack } from '../lib/stacks.mjs';
import { withStackScope } from '../lib/stack-scope.mjs';
const LAYOUT = { ...REPO_LAYOUT, context: join(REPO_LAYOUT.collection, 'fixture', 'sannr.json') };
import { captureHttpContext, queryHttpContext, compactHttpContext } from '../lib/http-operation-context.mjs';
import { baselineNoteHistory } from '../lib/note-history.mjs';
import { budgetTokens } from '../lib/budget-measure.mjs';

const client = new URL('../lib/client.mjs', import.meta.url).href;
const execute = promisify(execFile);

async function fixture(t, handler) {
  const root = mkdtempSync(join(tmpdir(), 'http-known-context-'));
  const server = createServer(handler ?? ((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"label":"private-response-value","count":1}');
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(root, 'openapi.json'), JSON.stringify({ openapi: '3.0.0', paths: { '/items/{id}': { get: {} } } }));
  writeFileSync(join(root, LAYOUT.environments), JSON.stringify({ v: 1, default: 'local', environments: {
    local: { baseUrl: origin, contract: 'openapi.json' }, other: { baseUrl: origin, contract: 'openapi.json' },
  } }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(API_|SANNR_)/.test(key)) delete env[key];
  Object.assign(env, { API_CONFIG: join(root, LAYOUT.environments), API_CONTEXT_DIR: root,
    API_EVIDENCE: join(root, 'evidence'), API_USAGE_LOG: join(root, 'usage.jsonl'),
    SANNR_HOME: join(root, 'home'), API_CONTEXT_OFF: '0', API_FRICTION_OFF: '1', API_BUDGET: '4000' });
  // R7: legacy-shaped fixture configuration remains a convenient test input,
  // but every capture request resolves current, independently scoped stacks.
  const syncStacks = () => {
    const configured = JSON.parse(readFileSync(join(root, LAYOUT.environments), 'utf8'));
    const environments = Object.fromEntries(Object.entries(configured.environments).map(([name, value]) =>
      [name, { ...value, contract: `../../../${value.contract}` }]));
    writeFileSync(join(root, REPO_LAYOUT.collection, 'fixture', 'stack.json'), JSON.stringify({ v: 1, name: 'fixture',
      default_environment: configured.default, environments }));
    writeFileSync(join(root, REPO_LAYOUT.directory, 'defaults.json'), JSON.stringify({ default_stack: 'fixture' }));
    for (const [name, value] of Object.entries(configured.hosts ?? {}))
      writeFileSync(join(root, REPO_LAYOUT.collection, name, 'stack.json'), JSON.stringify({ v: 1, name,
        default_environment: 'local', environments: { local: { ...value, contract: `../../../${value.contract}` } } }));
  };
  const scope = fn => { syncStacks(); return withStackScope(resolveStack(root, { stack: 'fixture', environment: 'local' }), fn); };
  const run = async (program, overrides = {}) => {
    syncStacks();
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e',
      `const { apiRequest } = await import(${JSON.stringify(client)}); ${program}`],
    { cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout);
  };
  const request = (args = { path: '/items/42' }, overrides) =>
    run(`process.stdout.write(JSON.stringify(await apiRequest(${JSON.stringify(args)})));`, overrides);
  return { root, origin, env, run, request, scope };
}

test('later HTTP requests receive saved statuses, shapes and assertions separately from legacy verification', async t => {
  let calls = 0;
  const f = await fixture(t, (_req, res) => {
    res.writeHead(++calls === 1 ? 422 : 200, { 'content-type': 'application/json' });
    res.end('{"label":"private-response-value","count":1,"authorization":"private-response-auth"}');
  });
  const legacy = { verified_at: null, contract_digest: null, shape_hash: null, status_codes: [], fields: {},
    notes: ['Existing author guidance with an unchecked run reference.'] };
  writeFileSync(join(f.root, LAYOUT.context), JSON.stringify({ v: 0, api: {}, operations: { 'GET /items/{id}': legacy } }));
  const result = await f.run(`
    const first = await apiRequest({ path: '/items/41', params: { filter: 'private-query-value' }, expect: [{ status: 422 }] });
    const second = await apiRequest({ path: '/items/42' });
    const third = await apiRequest({ path: '/items/43', capture_context: false });
    process.stdout.write(JSON.stringify({ first, second, third }));`);
  assert.equal(result.first.ok, true);
  assert.equal(result.first.known.scoped, undefined, 'a call cannot return its own observation as prior knowledge');
  const first = result.second.known.scoped.observations[0];
  assert.equal(first.id, result.first.context_capture.observation_id);
  assert.notEqual(first.id, result.second.context_capture.observation_id);
  assert.equal(first.verification, 'client-observation');
  assert.equal(first.response_status, 422);
  assert.equal(first.outcome, 'error');
  assert.deepEqual(first.assertions, { passed: 1, failed: 0 });
  assert.equal(result.second.assertions, null, 'earlier assertions are not assertions of this request');
  assert.equal(first.response_shape.properties.label.type, 'string');
  assert.equal(first.request_shape.properties.params.properties.filter.type, 'string');
  assert.equal(first.evidence[0].state, 'matching');
  assert.equal(first.declaration.responseValidated, false);
  assert.deepEqual(result.second.known.notes, legacy.notes);
  assert.equal(result.second.known.verified_at, null);
  assert.equal(result.second.known.confidence, 'unverified');
  assert.deepEqual(result.third.context_capture, { state: 'disabled', reason: 'request-opt-out' });
  assert.deepEqual(result.third.known.scoped.observations.map(o => o.response_status), [200, 422]);
  assert.equal(result.third.known.scoped.observations[0].assertions, undefined);
  assert.doesNotMatch(JSON.stringify(result.third.known.scoped), /private-response-value|private-response-auth|private-query-value|\/items\/4[123]/);
  const saved = JSON.parse(readFileSync(join(f.root, LAYOUT.context), 'utf8'));
  assert.deepEqual(saved.operations['GET /items/{id}'], legacy);
  assert.equal(Object.values(saved.api_context.operations)[0].observations.length, 2);
});

test('named upstreams retrieve their own scoped history without primary legacy notes', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.root, 'vendor.json'), JSON.stringify({ openapi: '3.0.0', paths: { '/items/{id}': { get: {} } } }));
  writeFileSync(join(f.root, LAYOUT.environments), JSON.stringify({ v: 1, default: 'local', environments: {
    local: { baseUrl: f.origin, contract: 'openapi.json' },
  }, hosts: { vendor: { baseUrl: `${f.origin}/vendor`, contract: 'vendor.json', contractPathPrefix: '/vendor' } } }));
  writeFileSync(join(f.root, LAYOUT.context), JSON.stringify({ v: 0, api: {}, operations: {
    'GET /vendor/items/{id}': { notes: ['Primary-only guidance must not cross into vendor context.'] },
  } }));
  const result = await f.run(`
    const primary = await apiRequest({ path: '/items/41' });
    const first = await apiRequest({ upstream: 'vendor', path: '/items/42' });
    const second = await apiRequest({ upstream: 'vendor', path: '/items/43' });
    process.stdout.write(JSON.stringify({ primary, first, second }));`);
  assert.equal(result.first.known, null);
  const known = result.second.known;
  assert.equal(known.notes, undefined);
  assert.equal(known.verified_at, undefined);
  assert.equal(known.scoped.identity.provider, `${f.origin}/vendor`);
  assert.equal(known.scoped.identity.endpoint, `${f.origin}/vendor/items/{id}`);
  assert.equal(known.scoped.identity.operation, 'GET /items/{id}');
  assert.deepEqual(known.scoped.observations.map(o => o.id), [result.first.context_capture.observation_id]);
  assert.notEqual(known.scoped.observations[0].id, result.primary.context_capture.observation_id);
});

test('environment, contract, route and explicit API overrides cannot borrow scoped HTTP history', async t => {
  const f = await fixture(t);
  await f.request();
  const otherEnvironment = await f.request({ path: '/items/43' }, { API_ENV: 'other' });
  assert.equal(otherEnvironment.ok, true);
  assert.equal(otherEnvironment.context_capture.state, 'captured');
  assert.equal(otherEnvironment.known?.scoped, undefined);
  // Same declared routes, different bytes: a new contract identity, not a re-verification.
  writeFileSync(join(f.root, 'changed.json'), JSON.stringify({ openapi: '3.0.0', info: { title: 'changed' }, paths: { '/items/{id}': { get: {} } } }));
  // R3: ambient single-provider overrides cannot redirect a selected stack.
  const ambient = await f.request({ path: '/items/44' }, { API_CONTRACT: join(f.root, 'changed.json') });
  assert.ok(ambient.known?.scoped, 'The selected stack retains its own declared contract');
  const configured = JSON.parse(readFileSync(join(f.root, LAYOUT.environments), 'utf8'));
  configured.environments.local.contract = 'changed.json';
  writeFileSync(join(f.root, LAYOUT.environments), JSON.stringify(configured));
  assert.equal((await f.request({ path: '/items/44' })).known?.scoped, undefined);
  const unknown = await f.request({ path: '/unbound/45', capture_context: true });
  assert.equal(unknown.known?.scoped, undefined);
  assert.equal(unknown.context_capture.code, 'HTTP_CONTEXT_ROUTE_UNRESOLVED');
  const override = await f.request({ path: '/items/46' }, { API_BASE_URL: `${f.origin}/elsewhere` });
  assert.ok(override.known?.scoped, 'An ambient base override cannot borrow another provider or replace stack configuration');
  assert.equal(override.context_capture.identity.provider, f.origin);
  configured.environments.local.baseUrl = `${f.origin}/elsewhere`;
  writeFileSync(join(f.root, LAYOUT.environments), JSON.stringify(configured));
  const changedProvider = await f.request({ path: '/items/47' });
  assert.equal(changedProvider.known?.scoped, undefined, 'A real stack configuration change cannot borrow old provider history');
  const saved = Object.values(JSON.parse(readFileSync(join(f.root, LAYOUT.context), 'utf8')).api_context.operations)[0];
  for (const changed of [
    { provider: 'https://different.example.invalid' }, { environment: 'unobserved' },
    { endpoint: `${f.origin}/different/{id}` }, { operation: 'POST /items/{id}' },
    { contractDigest: null },
  ]) assert.equal(f.scope(() => queryHttpContext(f.root, { ...saved.identity, ...changed }, { env: f.env })), null);
});

test('global context opt-out suppresses retrieval and leaves saved observations unchanged', async t => {
  const f = await fixture(t);
  await f.request();
  const before = readFileSync(join(f.root, LAYOUT.context), 'utf8');
  const disabled = await f.request({ path: '/items/44', capture_context: true }, { API_CONTEXT_OFF: '1' });
  assert.equal(disabled.known, null);
  assert.deepEqual(disabled.context_capture, { state: 'disabled', reason: 'API_CONTEXT_OFF' });
  assert.equal(readFileSync(join(f.root, LAYOUT.context), 'utf8'), before);
});

test('damaged scoped history cannot fail an otherwise successful HTTP response', async t => {
  const f = await fixture(t);
  await f.request();
  const file = join(f.root, LAYOUT.context), saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.api_context.v = 99;
  writeFileSync(file, JSON.stringify(saved));
  const result = await f.request();
  assert.equal(result.status, 200);
  assert.equal(result.ok, true);
  assert.equal(result.context_capture.state, 'failed');
  assert.equal(result.known.scoped.observations.length, 0);
  assert.ok(result.known.scoped.issues.some(issue => issue.code.startsWith('CONTEXT_')));
});

test('large prior observations pay the HTTP response budget, with explicit omissions', async t => {
  const f = await fixture(t);
  const first = await f.request();
  const identity = first.context_capture.identity;
  for (let i = 0; i < 5; i++) f.scope(() => captureHttpContext(f.root, { capture_context: true, identity,
    response: Object.fromEntries(Array.from({ length: 50 }, (_, n) => [`field_${n}`, { label: 'private-large-value' }])),
    status: 200, complete: true, attempts: 1, evidencePath: join(f.root, REPO_LAYOUT.evidence, 'fixture', `${first.evidence}.json`) }, { env: f.env }));
  for (const budget of [800, 400, 200]) {
    const result = await f.request({ path: '/items/45', capture_context: false }, { API_BUDGET: String(budget) });
    assert.ok(Math.ceil(JSON.stringify(result).length / 4) <= budget, `response exceeds ${budget}`);
    if (budget === 800) {
      assert.ok(result.known.scoped.observations.length > 0);
      assert.ok(result.known.scoped.omissions.observations > 0);
      assert.ok(result.known.scoped.observations.some(o => o.details_omitted));
    } else assert.ok(result.known?.withheld?.scoped || result.known?.scoped?.details_omitted
      || result.known?.scoped?.omissions.observations > 0);
    assert.doesNotMatch(JSON.stringify(result.known), /private-large-value/);
  }
});

test('unavailable provider diagnostics share the scoped history byte limit', () => {
  const context = { operation_id: `sha256:${'a'.repeat(64)}`,
    identity: { provider: 'https://api.example.invalid', environment: 'local', protocol: 'http',
      operation: 'GET /items/{id}', endpoint: 'https://api.example.invalid/items/{id}', contractDigest: `sha256:${'b'.repeat(64)}` },
    meaning: 'Earlier scoped observations and claims; not current verification. Assertion counts belong only to their saved observation.',
    observations: [], omissions: { observations: 1, operations: 1, evidence_checks: 1, issues: 0 },
    issues: Array.from({ length: 20 }, (_, i) => ({ repository: `fixture-${i}`, code: 'CONTEXT_INVALID' })) };
  for (const budget of [256, 512, 1000]) {
    const result = compactHttpContext(context, budget);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= budget);
    assert.equal((result.issues?.length ?? 0) + result.omissions.issues, 20);
  }
});

test('binary responses also budget prior scoped history instead of bypassing the shrink path', async t => {
  const f = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.alloc(128, 7));
  });
  const first = await f.request();
  assert.equal(first.mode, 'binary');
  for (const budget of [800, 400]) {
    const result = await f.request({ path: '/items/44', capture_context: false }, { API_BUDGET: String(budget) });
    assert.equal(result.mode, 'binary');
    assert.equal(result.binary.bytes, 128);
    assert.equal(result.data, null);
    assert.ok(Math.ceil(JSON.stringify(result).length / 4) <= budget);
    assert.ok(result.known?.scoped || result.known?.withheld?.scoped);
  }
});


test('provider failure details survive history pressure and credential echoes are scrubbed before shortening', async t => {
  const key = 'sk-proj-' + 'secret-credential-fragment-'.repeat(18);
  let calls = 0;
  const f = await fixture(t, (_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'expired_secret_key', type: 'invalid_request_error',
      message: ++calls === 1 ? `Expired credential ${key}; replace it.` : 'Credential expired; replace it.' } }));
  });
  writeFileSync(join(f.root, LAYOUT.environments), JSON.stringify({ v: 1, default: 'local', environments: {
    local: { baseUrl: f.origin, contract: 'openapi.json', auth: 'bearer:FIXTURE_KEY' },
  } }));
  writeFileSync(join(f.root, LAYOUT.context), JSON.stringify({ v: 0, api: {}, operations: {
    'GET /items/{id}': { notes: Array.from({ length: 8 }, (_, n) => `Earlier lesson ${n}: ` + 'Historical context. '.repeat(32)) },
  } }));
  for (const budget of [1000, 400]) {
    const result = await f.request({ path: '/items/42', expect: [{ status: 200 }] }, { API_BUDGET: String(budget), FIXTURE_KEY: key });
    assert.equal(result.status, 401);
    assert.equal(result.ok, false);
    assert.equal(result.assertions.failed, 1);
    assert.equal(result.provider_error.code, 'expired_secret_key');
    assert.equal(result.provider_error.type, 'invalid_request_error');
    assert.match(result.provider_error.message, budget === 1000 ? /withheld: secret/ : /replace it/);
    assert.doesNotMatch(JSON.stringify(result), /secret-credential-fragment/);
    assert.ok(budgetTokens(result) <= (result.budget_min ?? budget));
    assert.equal(result.known.notes.length, 8, 'every earlier lesson arrives whole at every budget');
    assert.ok(result.evidence);
  }
});

test('small passing reads compact duplicated history while retaining lessons and their retrieval command', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.root, LAYOUT.context), JSON.stringify({ v: 0, api: {}, operations: {
    'GET /items/{id}': { notes: ['A useful operation lesson.'] },
  } }));
  await f.request();
  const full = await f.request({ path: '/items/42', capture_context: false });
  const compact = await f.request({ path: '/items/42', capture_context: false, expect: [{ status: 200 }] });
  assert.deepEqual(compact.known.notes, full.known.notes);
  assert.deepEqual(compact.known.scoped.observations.map(row => row.id), full.known.scoped.observations.map(row => row.id));
  assert.match(compact.known.show_command, /show.*GET \/items\/\{id\}.*--stack.*fixture.*--env.*local/);
  assert.ok(JSON.stringify(compact.known).length < JSON.stringify(full.known).length * 0.75);
  assert.equal(compact.ok, true);
  assert.equal(compact.assertions.passed, 1);
});

test('a successful HTTP response names failed persistence and its repair command', async t => {
  const f = await fixture(t);
  await f.request();
  const path = join(f.root, LAYOUT.context), ctx = JSON.parse(readFileSync(path, 'utf8'));
  const entry = Object.values(ctx.api_context.operations)[0];
  entry.observations = Array.from({ length: 28 }, (_, n) => ({ ...entry.observations[0], id: `overfull-${n}` }));
  writeFileSync(path, JSON.stringify(ctx));
  const result = await f.request({ path: '/items/42', expect: [{ status: 200 }] });
  assert.equal(result.ok, true);
  assert.equal(result.context_capture.persistence, 'failed');
  assert.equal(result.context_capture.reason, 'history-overflow');
  assert.match(result.context_capture.message, /28.*20/);
  assert.match(result.context_capture.command, /context repair --stack fixture/);
});

// B1 (2026-11-30 review), revised by decision 0037: saved notes and stack
// facts are outside the response budget, so an error body of any size never
// costs them their place. Only context the budget still counts is trimmed
// ahead of an error body, and only when that lets the body be returned whole.
const errorFacts = Array.from({ length: 4 }, (_, n) => `Stack fact ${n}: every endpoint on this stack needs the tenant header.`);
const errorLessons = Array.from({ length: 8 }, (_, n) =>
  `Lesson ${n}: when the provider rejects this call the account usually lacks the reporting scope; check the dashboard before retrying.`);
async function errorFixture(t, contentType, body) {
  const f = await fixture(t, (_req, res) => { res.writeHead(400, { 'content-type': contentType }); res.end(body); });
  const history = notes => baselineNoteHistory({ notes, notes_provenance: notes.map(() => ({ by: 'fixture', at: '2026-11-30' })),
    notes_superseded: notes.map(() => null) });
  writeFileSync(join(f.root, LAYOUT.context), JSON.stringify({ v: 0, api: {}, stack_facts: history(errorFacts),
    operations: { 'GET /items/{id}': history(errorLessons) } }));
  return f;
}
const assertDelivered = (result, budget) => {
  const delivered = result.known.notes ?? [];
  // Stack facts lead and every one arrives; the operation lessons follow in order.
  assert.deepEqual(delivered.slice(0, 4), errorFacts, `budget ${budget}: ${JSON.stringify(result.known)}`);
  assert.deepEqual(delivered, [...errorFacts, ...errorLessons].slice(0, delivered.length));
  assert.equal(result.known.stack_facts.shown, 4);
  assert.equal(result.known.stack_facts.total, 4);
  assert.equal(delivered.length, 12, `budget ${budget}: every note arrives`);
  assert.equal(result.known.withheld?.notes, undefined);
  assert.ok(budgetTokens(result) <= budget || result.budget_min, `response exceeds ${budget}`);
  if (result.budget_min) assert.ok(budgetTokens(result) <= result.budget_min);
  return delivered.length;
};

test('a large JSON error body is dropped without withholding saved notes and stack facts', async t => {
  const body = JSON.stringify({ error: { code: 'insufficient_scope', type: 'invalid_request_error',
    message: 'The account lacks the reporting scope for this call.' },
  details: Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`field_${i}`, `value ${i} rejected by upstream validation ${'x'.repeat(40)}`])) });
  const f = await errorFixture(t, 'application/json', body);
  const delivered = {};
  for (const budget of [400, 800, 1200]) {
    const result = await f.request({ path: '/items/42', capture_context: false }, { API_BUDGET: String(budget) });
    assert.equal(result.status, 400);
    assert.equal(result.data, null);
    assert.deepEqual(result.provider_error, { code: 'insufficient_scope', type: 'invalid_request_error',
      message: 'The account lacks the reporting scope for this call.' });
    delivered[budget] = assertDelivered(result, budget);
  }
  assert.deepEqual(delivered, { 400: 12, 800: 12, 1200: 12 });
});

test('a large text error body is cut without withholding saved notes and stack facts', async t => {
  const body = 'Upstream rejected the request: the account lacks the reporting scope.\n'.repeat(300);
  const f = await errorFixture(t, 'text/plain', body);
  const result = await f.request({ path: '/items/42', capture_context: false }, { API_BUDGET: '800' });
  assert.equal(result.status, 400);
  assert.equal(typeof result.data, 'string');
  assert.ok(result.data.endsWith('…') && body.startsWith(result.data.slice(0, -1)), 'the body is cut, not replaced');
  assert.ok(result.data.length < body.length);
  assert.match(result.discovery.truncated, new RegExp(`body truncated from ${body.length} characters`));
  assert.equal(assertDelivered(result, 800), 12);
});

test('a small error body that fits beside the saved notes is returned whole, with every note', async t => {
  const failure = { error: { code: 'insufficient_scope', type: 'invalid_request_error',
    message: 'The account lacks the reporting scope for this call.' },
  details: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`field_${i}`, `value ${i} rejected by upstream validation`])) };
  const f = await errorFixture(t, 'application/json', JSON.stringify(failure));
  const result = await f.request({ path: '/items/42', capture_context: false }, { API_BUDGET: '800' });
  assert.equal(result.status, 400);
  assert.deepEqual(result.data, failure);
  assert.equal(assertDelivered(result, 800), 12);
  assert.equal(result.budget_min, undefined);
});
