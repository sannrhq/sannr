import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { CONTEXT_FILE, loadContext } from '../lib/context.mjs';
import { importPostman } from '../lib/import.mjs';
import { prepareImportedTestClaims, saveImportedTestClaims } from '../lib/imported-test-claims.mjs';

const CLI = resolve('bin/cli.mjs');
function fixture(t) { const root = mkdtempSync(join(tmpdir(), 'import-cli-claims-')); t.after(() => rmSync(root, { recursive: true, force: true })); return root; }
function run(root, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('API_')));
  return spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env: { ...env, NO_COLOR: '1' } });
}
const collection = () => ({ info: { name: 'Health', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  item: [{ name: 'Health', request: { method: 'GET', url: 'https://fixture.invalid/health' },
    event: [{ listen: 'test', script: { exec: ['pm.test("status", () => { pm.response.to.have.status(200); });'] } }] }] });

test('actual CLI import saves durable source claims; previews and repeated imports preserve bytes', t => {
  const root = fixture(t), source = join(root, 'collection.json'); writeFileSync(source, JSON.stringify(collection()));
  for (const flag of ['--json', '--dry-run']) {
    const result = run(root, 'import', source, '--suite', 'health', flag);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(root, CONTEXT_FILE)), false);
  }
  const written = run(root, 'import', source, '--suite', 'health');
  assert.equal(written.status, 0, written.stderr);
  assert.match(written.stdout, /source claims/);
  const before = readFileSync(join(root, CONTEXT_FILE), 'utf8');
  const ctx = loadContext(root); assert.equal(Object.values(ctx.imported_test_claims.sources)[0].claims.length, 1);
  assert.deepEqual(ctx.operations, {});
  const repeated = run(root, 'import', source, '--suite', 'health'); assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(readFileSync(join(root, CONTEXT_FILE), 'utf8'), before);
  for (const flag of ['--json', '--dry-run']) {
    const preview = run(root, 'import', source, '--suite', 'health', flag);
    assert.equal(preview.status, 0);
    if (flag === '--json') assert.ok(JSON.parse(preview.stdout).report);
    assert.equal(readFileSync(join(root, CONTEXT_FILE), 'utf8'), before);
  }
  const shown = run(root, 'show', 'GET /health'); assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).from_tests.claims[0].state, 'unverified');
  const broken = collection(); broken.item[0].event = [];
  writeFileSync(source, JSON.stringify(broken));
  const failed = run(root, 'import', source, '--suite', 'health'); assert.notEqual(failed.status, 0);
  assert.equal(readFileSync(join(root, CONTEXT_FILE), 'utf8'), before);
});

test('import refreshes only existing managed pointers with a separate from-tests count', t => {
  const root = fixture(t);
  const connect = run(root, 'connect', '--agent', 'claude'); assert.equal(connect.status, 0, connect.stderr);
  const source = join(root, 'collection.json'); writeFileSync(source, JSON.stringify(collection()));
  const imported = run(root, 'import', source, '--suite', 'health'); assert.equal(imported.status, 0, imported.stderr);
  const instructions = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  assert.match(instructions, /0 operations; 0 written, 0 observed, 0 asserted, 0 verified/);
  assert.match(instructions, /1 claims from imported tests/);
  assert.match(imported.stdout, /updated AGENTS.md/);
});

// --- where the claims are saved in a repository with stacks ----------------
// A request through a stack reads that stack's knowledge file and no other.
const stackFile = (root, stack) => join(root, '.sannr/stacks', stack, 'sannr.json');
const claimsIn = file => existsSync(file)
  ? Object.values(JSON.parse(readFileSync(file, 'utf8')).imported_test_claims?.sources ?? {}).flatMap(source => source.claims.map(claim => `${source.suite} ${claim.operation}: ${claim.state}`))
  : null;
const refusal = result => JSON.parse(result.stderr || result.stdout).error.code;
const addStack = (root, name) => assert.equal(run(root, 'stack', 'add', name, '--base-url', 'https://fixture.invalid', '--env', 'local').status, 0);
// The single-store file as an import left it before claims followed the stack:
// the same two library calls, with no stack in scope.
function leaveClaimsInSingleStore(root, suite) {
  const sourceText = JSON.stringify(collection());
  saveImportedTestClaims(root, prepareImportedTestClaims(importPostman(collection(), { suiteName: suite, sourceText })));
}

test('an import that creates its stack saves its test claims in that stack; a request through the stack shows them and a suite run marks them checked', async t => {
  const root = fixture(t);
  // The run is a child process that must be answered while it waits, so this
  // one is started without blocking the server below.
  const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"ok"}'); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const doc = collection(); doc.info.name = 'Shop API'; doc.item[0].request.url = `http://127.0.0.1:${server.address().port}/health`;
  const source = join(root, 'collection.json'); writeFileSync(source, JSON.stringify(doc));

  const imported = run(root, 'import', source, '--suite', 'shop', '--environment-name', 'local');
  assert.equal(imported.status, 0, imported.stderr);
  assert.deepEqual(claimsIn(stackFile(root, 'shop')), ['shop GET /health: unverified']);
  assert.equal(existsSync(join(root, CONTEXT_FILE)), false, 'a repository with a stack gets no single-store file from an import');
  assert.match(imported.stdout, /imported test knowledge: recorded; 1 source claims \(import does not verify them\) in \.sannr\/stacks\/shop\/sannr\.json/);
  const shown = run(root, 'show', 'GET /health', '--stack', 'shop'); assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).from_tests.claims[0].state, 'unverified');

  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('API_')));
  const child = spawn(process.execPath, [CLI, 'suite', 'run', 'shop'], { cwd: root, env: { ...env, NO_COLOR: '1', API_FRICTION_OFF: '1' }, stdio: 'ignore' });
  assert.equal(await new Promise((done, failed) => { child.once('error', failed); child.once('close', done); }), 0);
  assert.deepEqual(claimsIn(stackFile(root, 'shop')), ['shop GET /health: verified']);
  assert.equal(JSON.parse(run(root, 'show', 'GET /health', '--stack', 'shop').stdout).from_tests.claims[0].state, 'verified');
});

test('an import that names no stack saves its test claims in the only or default stack, --stack names another, and with several stacks and no default it refuses before writing anything', t => {
  const root = fixture(t), source = join(root, 'collection.json'); writeFileSync(source, JSON.stringify(collection()));
  const suiteFile = name => join(root, '.sannr/stacks/suites', `${name}.json`);
  addStack(root, 'shop');
  assert.equal(run(root, 'import', source, '--suite', 'one').status, 0);
  assert.deepEqual(claimsIn(stackFile(root, 'shop')), ['one GET /health: unverified']);

  addStack(root, 'billing');
  for (const flags of [[], ['--dry-run'], ['--json']]) {
    const refused = run(root, 'import', source, '--suite', 'two', ...flags);
    assert.equal(refused.status, 1);
    assert.equal(refusal(refused), 'STACK_REQUIRED');
  }
  const missing = run(root, 'import', source, '--suite', 'two', '--stack', 'nosuch');
  assert.equal(missing.status, 1);
  assert.equal(refusal(missing), 'STACK_NOT_FOUND');
  assert.equal(existsSync(suiteFile('two')), false, 'a refused import writes no suite');
  assert.equal(existsSync(join(root, '.sannr/stacks/nosuch')), false);

  const named = run(root, 'import', source, '--suite', 'two', '--stack', 'billing');
  assert.equal(named.status, 0, named.stderr);
  assert.match(named.stdout, /in \.sannr\/stacks\/billing\/sannr\.json/);
  assert.deepEqual(claimsIn(stackFile(root, 'billing')), ['two GET /health: unverified']);
  assert.deepEqual(claimsIn(stackFile(root, 'shop')), ['one GET /health: unverified']);

  writeFileSync(join(root, '.sannr/defaults.json'), JSON.stringify({ default_stack: 'shop' }));
  assert.equal(run(root, 'import', source, '--suite', 'three').status, 0);
  assert.deepEqual(claimsIn(stackFile(root, 'shop')), ['one GET /health: unverified', 'three GET /health: unverified']);
  assert.equal(existsSync(join(root, CONTEXT_FILE)), false);
});

test('importing a collection again takes the claims an earlier import left in the single-store file, and removes that file only when it holds nothing else', t => {
  const root = fixture(t), source = join(root, 'collection.json'); writeFileSync(source, JSON.stringify(collection()));
  addStack(root, 'shop');
  leaveClaimsInSingleStore(root, 'health');
  assert.deepEqual(claimsIn(join(root, CONTEXT_FILE)), ['health GET /health: unverified']);
  assert.match(run(root, 'migrate', '--dry-run').stdout, /Would migrate 1 files/);

  const again = run(root, 'import', source, '--suite', 'health');
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(claimsIn(stackFile(root, 'shop')), ['health GET /health: unverified']);
  assert.equal(existsSync(join(root, CONTEXT_FILE)), false);
  assert.match(again.stdout, /removed \.sannr\/stacks\/sannr\.json: it held only the 1 claim\(s\) an earlier import of this source left there/);
  assert.match(run(root, 'migrate', '--dry-run').stdout, /Would migrate 0 files/);

  // Another collection's claims are still in the file: only this source's go.
  leaveClaimsInSingleStore(root, 'health');
  leaveClaimsInSingleStore(root, 'other');
  const other = JSON.stringify(Object.values(loadContext(root).imported_test_claims.sources).find(entry => entry.suite === 'other'));
  const kept = run(root, 'import', source, '--suite', 'health');
  assert.equal(kept.status, 0, kept.stderr);
  assert.deepEqual(Object.values(loadContext(root).imported_test_claims.sources).map(entry => JSON.stringify(entry)), [other]);
  assert.match(kept.stdout, /took the 1 claim\(s\) an earlier import of this source left in \.sannr\/stacks\/sannr\.json, which no stack reads; the rest of that file is unchanged/);
});

test('an import into a stack whose knowledge file is missing saves no test claims, says so, and writes no knowledge file', t => {
  const root = fixture(t), source = join(root, 'collection.json'); writeFileSync(source, JSON.stringify(collection()));
  addStack(root, 'shop');
  rmSync(stackFile(root, 'shop'));
  const imported = run(root, 'import', source, '--suite', 'health');
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(existsSync(stackFile(root, 'shop')), false);
  assert.equal(existsSync(join(root, CONTEXT_FILE)), false);
  assert.doesNotMatch(imported.stdout, /imported test knowledge: recorded/);
  assert.match(imported.stdout, /imported test knowledge: not saved; stack 'shop' has no knowledge file\. Restore \.sannr\/stacks\/shop\/sannr\.json from version control, then import again\./);
});

const insomnia4 = `_type: export
__export_format: 4
resources:
  - _type: workspace
    _id: workspace
    name: Fixture
  - _type: request
    _id: health
    parentId: workspace
    name: Health
    method: GET
    url: https://fixture.invalid/health
  - _type: response
    parentId: health
    statusCode: 200
`;
const insomnia5 = `type: collection.insomnia.rest/5.0
name: Fixture
collection:
  - name: Health
    method: GET
    url: https://fixture.invalid/health
    responses:
      - statusCode: 200
`;
for (const [version, yaml] of [['v4', insomnia4], ['v5', insomnia5]]) test(`CLI routes Insomnia ${version} YAML to its own decoder`, t => {
  const root = fixture(t), source = join(root, 'collection.yaml'); writeFileSync(source, yaml);
  const result = run(root, 'import', source, '--suite', 'insomnia', '--json');
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout); assert.match(out.report.source_kind, /insomnia/);
  assert.equal(out.suite.requests[0].path, '/health'); assert.deepEqual(out.suite.requests[0].expect, [{ status: 200 }]);
  assert.equal(existsSync(join(root, CONTEXT_FILE)), false);
});

test('Insomnia environment YAML saves names only and does not manufacture a runnable suite', t => {
  const root = fixture(t), source = join(root, 'environment.yaml');
  writeFileSync(source, 'type: environment.insomnia.rest/5.0\nname: fixture\nenvironments:\n  name: base\n  data:\n    password: private-value-do-not-copy\n');
  const result = run(root, 'import', source); assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /private-value-do-not-copy/);
  const facts = readFileSync(join(root, '.sannr/stacks/suites/fixture.environment-facts.json'), 'utf8');
  assert.match(facts, /password/); assert.doesNotMatch(facts, /private-value-do-not-copy/);
  assert.equal(existsSync(join(root, '.sannr/stacks/suites/fixture.json')), false);
  assert.equal(existsSync(join(root, CONTEXT_FILE)), false);
});
