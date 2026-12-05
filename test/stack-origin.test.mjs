// A stack gets an origin in two ways only: a random one when this version
// creates it, or its source's when it is imported. A stack that exists without
// one keeps none, whatever this version does to it. Local fixtures only; no
// API request is sent.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LAYOUT } from '../lib/layout.mjs';
import { CONTEXT_BASENAME, FEEDBACK_STACK_NAME, HOME_ENV_NAME } from '../lib/brand.mjs';
import { createMcpSession } from '../lib/mcp-transport.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const originFile = (root, stack) => join(root, LAYOUT.collection, stack, 'origin.json');
const gitIn = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });

function scratch(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'stack-origin-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home'); mkdirSync(home);
  return { base, env: { PATH: process.env.PATH, HOME: home, [HOME_ENV_NAME]: join(home, 'state'), NO_COLOR: '1', API_USAGE_LOG: '' } };
}
function repository(s, name) {
  const root = join(s.base, name); mkdirSync(root);
  gitIn(root, 'init', '-q');
  return root;
}
async function cli(s, root, args, expected = 0, env = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'bin/cli.mjs'), ...args], { cwd: root, env: { ...s.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', bytes => stdout += bytes); child.stderr.on('data', bytes => stderr += bytes);
  const timer = setTimeout(() => child.kill(), 60_000);
  const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  clearTimeout(timer);
  assert.equal(exit, expected, `${args.join(' ')}\n${stdout}${stderr}`);
  return expected ? stderr || stdout : stdout;
}
const origins = async (s, root, env = {}) => Object.fromEntries(JSON.parse(await cli(s, root, ['stacks', '--json'], 0, env)).stacks.map(row => [row.name, row.origin]));

test('a stack keeps one origin through later reads, writes and an operation moved out of or into it; two stacks differ', async t => {
  const s = scratch(t), root = repository(s, 'repo');
  assert.deepEqual(Object.keys(await origins(s, root)), [FEEDBACK_STACK_NAME], 'an empty repository lists only the packaged stack');
  await cli(s, root, ['stack', 'add', 'billing', '--base-url', 'https://billing.example.test']);
  await cli(s, root, ['stack', 'add', 'ledger', '--base-url', 'https://ledger.example.test']);
  const first = await origins(s, root);
  assert.match(first.billing, UUID);
  assert.match(first.ledger, UUID);
  assert.notEqual(first.billing, first.ledger);
  const bytes = readFileSync(originFile(root, 'billing'));

  await cli(s, root, ['note', 'GET /users', 'Returns a page of users.', '--stack', 'billing']);
  await cli(s, root, ['stack', 'move', '--to', 'ledger', 'GET /users']);
  assert.deepEqual(await origins(s, root), first);
  await cli(s, root, ['stack', 'move', '--to', 'billing', 'GET /users']);
  await cli(s, root, ['note', 'GET /users', 'A second lesson.', '--stack', 'billing', '--alongside']);
  assert.deepEqual(await origins(s, root), first);
  assert.ok(readFileSync(originFile(root, 'billing')).equals(bytes), 'the origin file is never rewritten');
  // A fork or clone of the repository carries the committed file, and so the origin.
  gitIn(root, 'add', '-A'); gitIn(root, 'commit', '-q', '-m', 'Stacks');
  gitIn(s.base, 'clone', '-q', root, 'fork');
  assert.deepEqual(await origins(s, join(s.base, 'fork')), first);

  // The packaged read-only stack has one fixed origin, the same in every installation.
  const other = repository(s, 'other');
  assert.equal((await origins(s, other))[FEEDBACK_STACK_NAME], first[FEEDBACK_STACK_NAME]);
  assert.match(first[FEEDBACK_STACK_NAME], UUID);
});

test('a new stack whose contract uses an origin.json case variant is refused as a stack metadata name, and nothing is written', async t => {
  const s = scratch(t), root = repository(s, 'repo');
  mkdirSync(join(root, 'contracts'));
  for (const filename of ['origin.json', 'Origin.json', 'ORIGIN.JSON']) {
    writeFileSync(join(root, 'contracts', filename), JSON.stringify({ openapi: '3.0.0', info: { title: 'Pets API', version: '1' },
      paths: { '/pets': { get: { responses: { 200: { description: 'ok' } } } } } }));
    const before = gitIn(root, 'status', '--porcelain', '--untracked-files=all').toString();
    const refusal = JSON.parse(await cli(s, root, ['stack', 'add', 'pets', '--base-url', 'https://pets.example.test', '--contract', `contracts/${filename}`], 1));
    assert.equal(refusal.error.code, 'STACK_CONTRACT_INVALID');
    assert.equal(refusal.error.message, 'The contract filename conflicts with a stack metadata file.');
    assert.equal(gitIn(root, 'status', '--porcelain', '--untracked-files=all').toString(), before);
    assert.equal(existsSync(join(root, LAYOUT.collection)), false);
  }
});

test('N1-09 an imported stack keeps its source origin and note identifiers; a re-import after the source corrects a note shows the same identifier with the new text and leaves a local note alone', async t => {
  const s = scratch(t), source = repository(s, 'source'), here = repository(s, 'here');
  const records = async (root, op) => JSON.parse(await cli(s, root, ['show', op, '--stack', 'billing', '--history'])).note_history.records;
  await cli(s, source, ['stack', 'add', 'billing', '--base-url', 'https://billing.example.test']);
  const first = JSON.parse(await cli(s, source, ['note', 'GET /users', 'Pages hold 20 users.', '--stack', 'billing']));
  gitIn(source, 'add', '-A'); gitIn(source, 'commit', '-q', '-m', 'Billing stack');
  const sourceOrigin = (await origins(s, source)).billing;
  const url = pathToFileURL(source).href;

  const imported = JSON.parse(await cli(s, here, ['stack', 'import', url, '--stack', 'billing', '--json']));
  assert.deepEqual(imported.stacks[0].origin, { state: 'imported', origin: sourceOrigin });
  assert.equal((await origins(s, here)).billing, sourceOrigin);
  const [arrived] = await records(here, 'GET /users');
  assert.equal(arrived.identifier, first.identifier);
  assert.equal(arrived.text, 'Pages hold 20 users.');
  const local = JSON.parse(await cli(s, here, ['note', 'GET /users', 'A local lesson.', '--stack', 'billing', '--alongside']));
  const localBefore = (await records(here, 'GET /users')).find(row => row.id === local.note_id);

  await cli(s, source, ['note', 'GET /users', 'Pages hold 50 users.', '--stack', 'billing', '--supersedes', first.note_id]);
  gitIn(source, 'commit', '-q', '-a', '-m', 'Correct the page size');
  const again = JSON.parse(await cli(s, here, ['stack', 'import', url, '--stack', 'billing', '--json']));
  assert.equal(again.stacks[0].notes.updated, 1);
  assert.deepEqual(again.stacks[0].origin, { state: 'unchanged', origin: sourceOrigin });
  const after = await records(here, 'GET /users');
  const current = after.filter(row => row.identifier === first.identifier && !row.superseded);
  assert.equal(current.length, 1);
  assert.equal(current[0].text, 'Pages hold 50 users.');
  assert.deepEqual(after.find(row => row.id === local.note_id), localBefore, 'the local note is untouched');
  assert.equal((await origins(s, here)).billing, sourceOrigin);
  // Only the imported note has a row, holding the source's identifier; the
  // local note has none and keeps one computed identifier through any number
  // of imports.
  await cli(s, here, ['stack', 'import', url, '--stack', 'billing', '--json']);
  const third = (await records(here, 'GET /users')).find(row => row.id === local.note_id);
  assert.match(localBefore.identifier, UUID);
  assert.deepEqual([third.identifier, third.identifier_stored], [localBefore.identifier, false], 'the local note keeps its name and has no row');
  const rows = JSON.parse(readFileSync(join(here, LAYOUT.collection, 'billing', CONTEXT_BASENAME), 'utf8')).operations['GET /users'].note_identifiers;
  assert.deepEqual(rows, [{ identifier: first.identifier, first: arrived.id }]);
});

const CONTRACT = { openapi: '3.0.0', info: { title: 'Pets API', version: '1' }, servers: [{ url: 'https://pets.example.test' }],
  paths: { '/pets': { get: { responses: { 200: { description: 'ok' } } } } } };
// Synthetic Postman exports for the import paths: one checked request, and
// environments that each give a loopback base URL.
const POSTMAN_SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';
const postmanCheck = { listen: 'test', script: { type: 'text/javascript', exec: ['pm.test("ok", function () { pm.response.to.have.status(200); });'] } };
const postmanCollection = raw => ({ info: { name: 'Orders', schema: POSTMAN_SCHEMA }, item: [{ name: 'Health', request: { method: 'GET', url: { raw } }, event: [postmanCheck] }] });
const postmanEnvironment = (name, baseUrl) => ({ id: '00000000-0000-4000-8000-000000000001', name, values: [{ key: 'baseUrl', value: baseUrl, type: 'default', enabled: true }],
  _postman_variable_scope: 'environment', _postman_exported_using: 'Postman/11.0.0' });
const withPostmanExports = root => {
  writeFileSync(join(root, 'orders.postman_collection.json'), JSON.stringify(postmanCollection('{{baseUrl}}/health')));
  writeFileSync(join(root, 'orders-host.postman_collection.json'), JSON.stringify(postmanCollection('http://127.0.0.1:4010/health')));
  writeFileSync(join(root, 'dev.postman_environment.json'), JSON.stringify(postmanEnvironment('Dev', 'http://127.0.0.1:4010')));
  writeFileSync(join(root, 'staging.postman_environment.json'), JSON.stringify(postmanEnvironment('Staging', 'http://127.0.0.1:4011')));
};
const ownStacks = async (s, root) => Object.fromEntries(Object.entries(await origins(s, root)).filter(([name]) => name !== FEEDBACK_STACK_NAME));
// No stack folder holds an origin file.
const originFiles = root => {
  const base = join(root, LAYOUT.collection);
  return existsSync(base) ? readdirSync(base).filter(name => existsSync(join(base, name, 'origin.json'))) : [];
};

// Every way this version creates a stack: a name for the scratch repository,
// what to put in it first, and the command.
const withContract = root => writeFileSync(join(root, 'openapi.json'), JSON.stringify(CONTRACT));
const withCall = root => writeFileSync(join(root, 'client.js'), "fetch('https://api.stripe.com/v1/charges');\n");
const CREATORS = [
  ['stack-add', null, ['stack', 'add', 'pets', '--base-url', 'https://pets.example.test']],
  ['connect-base-url', null, ['connect', '--base-url', 'https://pets.example.test']],
  ['connect-detected', withCall, ['connect']],
  ['init-contract', withContract, ['init', '--contract', 'openapi.json']],
  ['start-contract', withContract, ['start', '--contract', 'openapi.json']],
  ['import-environment-file', withPostmanExports, ['import', 'orders.postman_collection.json', '--environment-file', 'dev.postman_environment.json']],
  ['import-environment-name', withPostmanExports, ['import', 'orders-host.postman_collection.json', '--environment-name', 'dev']],
];

test('every path that creates a stack gives it a random origin', async t => {
  const s = scratch(t);
  const created = async (name, setup, args) => {
    const root = repository(s, name);
    setup?.(root);
    await cli(s, root, args);
    const stacks = await ownStacks(s, root);
    assert.equal(Object.keys(stacks).length, 1, `${name}: one stack`);
    const [origin] = Object.values(stacks);
    assert.match(origin, UUID, name); assert.equal(origin[14], '4', `${name}: random`);
    return origin;
  };
  const values = [];
  for (const [name, setup, args] of CREATORS) values.push(await created(name, setup, args));
  assert.equal(new Set(values).size, values.length, 'every new stack has its own origin');
});

// The knowledge file is where a note is saved. A stack created without one
// refuses its first note and tells the person to restore a file that never
// existed, so every path that creates a stack leaves one.
test('every path that creates a stack leaves a knowledge file, and a fact can be saved on the new stack at once', async t => {
  const s = scratch(t);
  for (const [name, setup, args] of CREATORS) {
    const root = repository(s, name);
    setup?.(root);
    await cli(s, root, args);
    const stacks = Object.keys(await ownStacks(s, root));
    assert.equal(stacks.length, 1, `${name}: one stack`);
    const file = join(root, LAYOUT.collection, stacks[0], CONTEXT_BASENAME);
    assert.ok(existsSync(file), `${name}: the new stack has a knowledge file`);
    await cli(s, root, ['note', '--stack', stacks[0], '--scope', 'stack', 'The API is versioned by a header.']);
    assert.match(readFileSync(file, 'utf8'), /versioned by a header/, `${name}: the fact is in the stack's own knowledge file`);
  }
});

// An import that changes a stack that already exists creates nothing: a stack
// whose knowledge file is missing keeps it missing, to be restored by a person.
test('an import of Postman environments says it wrote the knowledge file of a stack it creates, and writes none into a stack that already exists', async t => {
  const s = scratch(t);
  const knowledge = root => join(root, LAYOUT.collection, 'orders', CONTEXT_BASENAME);
  const importing = ['import', 'orders.postman_collection.json', '--environment-file', 'dev.postman_environment.json'];
  const fresh = repository(s, 'fresh'); withPostmanExports(fresh);
  const first = await cli(s, fresh, importing);
  assert.ok(first.split('\n').includes(`wrote ${LAYOUT.collection}/orders/${CONTEXT_BASENAME}`), first);
  await cli(s, fresh, ['note', 'POST /orders', 'Orders are created once per cart.', '--stack', 'orders']);
  const bytes = readFileSync(knowledge(fresh));
  // Importing again changes the stack; the knowledge file and its note stay as they are.
  const again = await cli(s, fresh, [...importing, '--environment-file', 'staging.postman_environment.json']);
  assert.ok(!again.split('\n').includes(`wrote ${LAYOUT.collection}/orders/${CONTEXT_BASENAME}`), again);
  assert.deepEqual(readFileSync(knowledge(fresh)), bytes);
  // A stack that exists with no knowledge file gets none from an import that changes it.
  const bare = repository(s, 'bare'); withPostmanExports(bare);
  await cli(s, bare, importing);
  unlinkSync(knowledge(bare));
  const changing = await cli(s, bare, [...importing, '--environment-file', 'staging.postman_environment.json']);
  assert.ok(changing.split('\n').includes(`wrote ${LAYOUT.collection}/orders/stack.json`), changing);
  assert.equal(existsSync(knowledge(bare)), false);
});

// An import of Postman environments creates a stack when it finds none under
// the name, and changes one when it does. Only the first is a creation.
test('an import of Postman environments says it wrote the origin of a stack it creates, and leaves the origin of a stack that already exists as it is', async t => {
  const s = scratch(t);
  const wrote = (output, file) => output.split('\n').includes(`wrote ${LAYOUT.collection}/orders/${file}`);
  const importing = (...more) => ['import', 'orders.postman_collection.json', '--environment-file', 'dev.postman_environment.json', ...more];

  const fresh = repository(s, 'fresh'); withPostmanExports(fresh);
  const first = await cli(s, fresh, importing());
  assert.ok(wrote(first, 'stack.json') && wrote(first, 'origin.json'), first);
  const { orders: origin } = await ownStacks(s, fresh);
  assert.match(origin, UUID); assert.equal(origin[14], '4', 'random');
  const later = await cli(s, fresh, importing('--environment-file', 'staging.postman_environment.json'));
  assert.ok(wrote(later, 'stack.json') && !wrote(later, 'origin.json'), later);
  assert.deepEqual(await ownStacks(s, fresh), { orders: origin }, 'a later import that changes the stack keeps its origin');

  // A stack as an earlier version leaves it: no origin.json.
  const older = repository(s, 'older'); withPostmanExports(older);
  await cli(s, older, ['stack', 'add', 'orders', '--base-url', 'http://127.0.0.1:4013']);
  unlinkSync(originFile(older, 'orders'));
  const changed = await cli(s, older, importing('--stack', 'orders'));
  assert.ok(wrote(changed, 'stack.json') && !wrote(changed, 'origin.json'), changed);
  assert.deepEqual(await ownStacks(s, older), { orders: null });
  assert.deepEqual(originFiles(older), []);

  // A stack that has an origin keeps the one it has.
  const added = repository(s, 'added'); withPostmanExports(added);
  await cli(s, added, ['stack', 'add', 'orders', '--base-url', 'http://127.0.0.1:4013']);
  const { orders: kept } = await ownStacks(s, added);
  const into = await cli(s, added, importing('--stack', 'orders'));
  assert.ok(wrote(into, 'stack.json') && !wrote(into, 'origin.json'), into);
  assert.deepEqual(await ownStacks(s, added), { orders: kept });
});

test('a stack created before this version keeps no origin through every kind of write by this version', async t => {
  const s = scratch(t), root = repository(s, 'repo');
  // A stack as an earlier version leaves it: no origin.json.
  for (const name of ['billing', 'ledger']) {
    await cli(s, root, ['stack', 'add', name, '--base-url', 'https://billing.example.test', '--auth', 'bearer:BILLING_KEY']);
    unlinkSync(originFile(root, name));
  }
  gitIn(root, 'add', '-A'); gitIn(root, 'commit', '-q', '-m', 'Stacks from an earlier version');
  const env = { BILLING_KEY: 'fixture-value-not-a-credential' };
  const note = async args => JSON.parse(await cli(s, root, ['note', ...args, '--stack', 'billing'], 0, env));
  const first = await note(['GET /users', 'Pages hold 20 users.']);
  const fixed = await note(['GET /users', 'Pages hold 50 users.', '--supersedes', first.note_id]);
  await cli(s, root, ['review', 'GET /users', '--note', fixed.note_id, '--decision', 'disputed', '--by', 'Alex', '--actor', 'person', '--reason', 'Check it.', '--stack', 'billing']);
  const other = await note(['GET /users', 'Users are sorted by name.', '--alongside']);
  await note(['GET /users', 'Gone.', '--retires', other.note_id, '--reason', 'removed']);
  await note(['Every response is JSON.', '--scope', 'stack']);
  await cli(s, root, ['note', 'The test account has two users.', '--scope', 'account', '--env', 'default', '--shared', '--stack', 'billing'], 0, env);
  await cli(s, root, ['note', 'GET /orders', 'Orders are paged.', '--stack', 'billing']);
  await cli(s, root, ['stack', 'move', '--to', 'ledger', 'GET /orders']);
  await cli(s, root, ['stack', 'move', '--to', 'billing', 'GET /orders']);
  writeFileSync(join(root, LAYOUT.graphManifest), JSON.stringify({ v: 1, repository: { id: 'acme/web', name: 'Web' }, nodes: [], dependencies: [], context: { providers: [] } }));
  for (const author of [undefined, 'Maya']) {
    const session = createMcpSession({ command: process.execPath, args: [join(ROOT, 'server.mjs')], cwd: root,
      env: { ...s.env, ...env, ...(author ? { API_AUTHOR: author } : {}) }, timeoutMs: 30_000 });
    try {
      await session.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'origin', version: '1' } });
      await session.notify('notifications/initialized');
      const call = async (name, args) => JSON.parse((await session.request('tools/call', { name, arguments: args })).result.content[0].text);
      const added = await note(['GET /users', `Kept for MCP ${author ?? 'none'}.`, '--alongside']);
      const retired = await call('api_note_retire', { operation: 'GET /users', stack: 'billing', retires: added.note_id, reason: 'removed', text: 'Retired through MCP.' });
      assert.equal(retired.retires, added.note_id);
      const fact = await call('api_context_record', { scope: 'stack', stack: 'billing', note: `A stack fact through MCP, author ${author ?? 'unset'}.`, alongside: true });
      assert.match(fact.note_id ?? '', /^sha256:/u, JSON.stringify(fact));
    } finally { session.close(); }
  }
  assert.deepEqual(await ownStacks(s, root), { billing: null, ledger: null });
  assert.deepEqual(originFiles(root), []);
});

// Every legacy layout `migrate` accepts leaves existing stacks in a new place,
// with no origin, whether git can answer or not.
const LEGACY_STORE = { v: 0, api: { name: 'Pets' }, operations: {} };
const LEGACY_CONFIG = { v: 1, default: 'prod', environments: { prod: { baseUrl: 'https://pets.example.test' } } };
const PRIOR = 'apiclient';
const marker = collection => ({ kind: 'repo-api-layout', v: 1, product: PRIOR, collection });
const LEGACY_LAYOUTS = {
  'root-level files': { [CONTEXT_BASENAME]: LEGACY_STORE, 'api-environments.json': LEGACY_CONFIG },
  'root-level hidden configuration only': { '.api-environments.json': LEGACY_CONFIG },
  'the single store in the current directory': { [LAYOUT.context]: LEGACY_STORE, [LAYOUT.environments]: LEGACY_CONFIG },
  'a single store under an earlier product directory': { [`.${PRIOR}/layout.json`]: marker('stacks'),
    [`.${PRIOR}/stacks/${PRIOR}.json`]: LEGACY_STORE, [`.${PRIOR}/config/api-environments.json`]: LEGACY_CONFIG },
  'named stacks under an earlier product directory': { [`.${PRIOR}/layout.json`]: marker('stacks'),
    [`.${PRIOR}/stacks/pets/stack.json`]: { v: 1, name: 'pets', default_environment: 'prod', environments: { prod: { baseUrl: 'https://pets.example.test' } } },
    [`.${PRIOR}/stacks/pets/${PRIOR}.json`]: { v: 0, api: { name: 'Pets' }, operations: {} } },
  'named stacks under an earlier product directory and collection name': { [`.${PRIOR}/layout.json`]: marker('apis'),
    [`.${PRIOR}/apis/pets/stack.json`]: { v: 1, name: 'pets', default_environment: 'prod', environments: { prod: { baseUrl: 'https://pets.example.test' } } },
    [`.${PRIOR}/apis/pets/${PRIOR}.json`]: { v: 0, api: { name: 'Pets' }, operations: {} } },
};
test('a migration from every legacy layout leaves its stacks with no origin, with git, without git on PATH and in a shallow clone', async t => {
  const s = scratch(t), noGit = join(s.base, 'no-git-path'); mkdirSync(noGit);
  for (const [layout, files] of Object.entries(LEGACY_LAYOUTS)) {
    const name = layout.replace(/[^a-z]+/gu, '-');
    const source = repository(s, `${name}-source`);
    for (const [path, value] of Object.entries(files)) {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      writeFileSync(join(source, path), `${JSON.stringify(value, null, 2)}\n`);
    }
    gitIn(source, 'add', '-A'); gitIn(source, 'commit', '-q', '-m', 'Legacy layout');
    writeFileSync(join(source, 'README.md'), 'later\n'); gitIn(source, 'add', '-A'); gitIn(source, 'commit', '-q', '-m', 'Later');
    for (const [mode, clone, env] of [['git', [], {}], ['no-git', [], { PATH: noGit }], ['shallow', ['--depth', '1'], {}]]) {
      const root = join(s.base, `${name}-${mode}`);
      gitIn(s.base, 'clone', '-q', ...clone, pathToFileURL(source).href, root);
      await cli(s, root, ['migrate', '--json'], 0, env);
      const stacks = await ownStacks(s, root);
      assert.ok(Object.keys(stacks).length >= 1, `${layout} (${mode}) migrated a stack`);
      assert.deepEqual(Object.values(stacks).filter(origin => origin !== null), [], `${layout} (${mode})`);
      const [stack] = Object.keys(stacks);
      await cli(s, root, ['note', 'GET /pets', 'Pets are paged.', '--stack', stack]);
      assert.equal((await ownStacks(s, root))[stack], null, `${layout} (${mode}): a later note gives none`);
      assert.deepEqual(originFiles(root), [], `${layout} (${mode})`);
    }
  }
});

test('an import keeps an origin stored here, stores none for a source without one, and refuses a source contract named origin.json', async t => {
  const s = scratch(t), source = repository(s, 'source'), here = repository(s, 'here');
  await cli(s, source, ['stack', 'add', 'billing', '--base-url', 'https://billing.example.test']);
  await cli(s, source, ['stack', 'add', 'ledger', '--base-url', 'https://ledger.example.test']);
  unlinkSync(originFile(source, 'ledger'));
  mkdirSync(join(source, 'c')); writeFileSync(join(source, 'c', 'origin.json'), JSON.stringify(CONTRACT));
  await cli(s, source, ['stack', 'add', 'pets', '--base-url', 'https://pets.example.test', '--contract', 'c/origin.json'], 1);
  gitIn(source, 'add', '-A'); gitIn(source, 'commit', '-q', '-m', 'Two stacks');
  const url = pathToFileURL(source).href, sourceOrigin = (await origins(s, source)).billing;
  const without = JSON.parse(await cli(s, here, ['stack', 'import', url, '--stack', 'ledger', '--json']));
  assert.deepEqual([without.stacks[0].origin.state, without.stacks[0].origin.reason], ['not_stored', 'SOURCE_ORIGIN_MISSING']);
  assert.equal((await ownStacks(s, here)).ledger, null);
  await cli(s, here, ['stack', 'import', url, '--stack', 'billing']);
  await cli(s, here, ['stack', 'import', url, '--stack', 'billing', '--as', 'billing-copy']);
  const copies = await ownStacks(s, here);
  assert.deepEqual([copies.billing, copies['billing-copy']], [sourceOrigin, sourceOrigin], 'copies of one source share its origin');
  const local = '0f0e0d0c-0b0a-4908-8706-050403020100';
  writeFileSync(originFile(here, 'billing'), `${JSON.stringify({ v: 1, origin: local }, null, 2)}\n`);
  const bytes = readFileSync(originFile(here, 'billing'));
  const again = JSON.parse(await cli(s, here, ['stack', 'import', url, '--stack', 'billing', '--json']));
  assert.deepEqual([again.stacks[0].origin.state, again.stacks[0].origin.origin, again.stacks[0].origin.source_origin], ['kept_local', local, sourceOrigin]);
  assert.ok(readFileSync(originFile(here, 'billing')).equals(bytes));

  // A source stack whose contract is named origin.json, as an earlier version could write it.
  const old = repository(s, 'old');
  mkdirSync(join(old, LAYOUT.collection, 'pets'), { recursive: true });
  writeFileSync(join(old, LAYOUT.collection, 'pets', 'stack.json'), JSON.stringify({ v: 1, name: 'pets', contract: 'origin.json', default_environment: 'default', environments: { default: { baseUrl: 'https://pets.example.test' } } }));
  writeFileSync(join(old, LAYOUT.collection, 'pets', 'origin.json'), JSON.stringify(CONTRACT));
  gitIn(old, 'add', '-A'); gitIn(old, 'commit', '-q', '-m', 'Old stack');
  const target = repository(s, 'target'), before = gitIn(target, 'status', '--porcelain', '--untracked-files=all').toString();
  const refusal = await cli(s, target, ['stack', 'import', pathToFileURL(old).href, '--stack', 'pets', '--json'], 1);
  assert.match(refusal, /"code": "STACK_CONTRACT_INVALID"/u);
  assert.equal(gitIn(target, 'status', '--porcelain', '--untracked-files=all').toString(), before);
});
