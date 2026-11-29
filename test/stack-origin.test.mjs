// Every stack has one stored origin, generated once: a new stack gets a random
// one, an existing stack gets one on its first write by this build, derived so
// that two clones agree. Local fixtures only; no API request is sent.
import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LAYOUT } from '../lib/layout.mjs';
import { CONTEXT_BASENAME, FEEDBACK_STACK_NAME, HOME_ENV_NAME } from '../lib/brand.mjs';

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

  // The packaged read-only stack has one fixed origin, the same in every installation.
  const other = repository(s, 'other');
  assert.equal((await origins(s, other))[FEEDBACK_STACK_NAME], first[FEEDBACK_STACK_NAME]);
  assert.match(first[FEEDBACK_STACK_NAME], UUID);
});

test('an existing stack gets the same origin in two clones that upgrade separately, and a different one in an unrelated repository', async t => {
  const s = scratch(t);
  // A stack as an earlier build left it: committed, with no origin.
  const committedStack = async name => {
    const root = repository(s, name);
    await cli(s, root, ['stack', 'add', 'billing', '--base-url', 'https://billing.example.test']);
    unlinkSync(originFile(root, 'billing'));
    gitIn(root, 'add', '-A'); gitIn(root, 'commit', '-q', '-m', 'Add the billing stack');
    return root;
  };
  const source = await committedStack('source');
  const clones = ['one', 'two'].map(name => { gitIn(s.base, 'clone', '-q', source, name); return join(s.base, name); });
  for (const clone of clones) assert.equal((await origins(s, clone)).billing, null, 'a read stores nothing');
  for (const clone of clones) await cli(s, clone, ['note', 'GET /users', 'Returns a page of users.', '--stack', 'billing']);
  const [one, two] = await Promise.all(clones.map(clone => origins(s, clone)));
  assert.match(one.billing, UUID);
  assert.equal(two.billing, one.billing);
  assert.ok(readFileSync(originFile(clones[0], 'billing')).equals(readFileSync(originFile(clones[1], 'billing'))));

  const unrelated = await committedStack('unrelated');
  await cli(s, unrelated, ['note', 'GET /users', 'Returns a page of users.', '--stack', 'billing']);
  const theirs = (await origins(s, unrelated)).billing;
  assert.match(theirs, UUID);
  assert.notEqual(theirs, one.billing);
  assert.ok(existsSync(originFile(unrelated, 'billing')));
});

test('a new stack whose contract is named origin.json is refused as a stack metadata name, and nothing is written', async t => {
  const s = scratch(t), root = repository(s, 'repo');
  mkdirSync(join(root, 'contracts'));
  writeFileSync(join(root, 'contracts', 'origin.json'), JSON.stringify({ openapi: '3.0.0', info: { title: 'Pets API', version: '1' },
    paths: { '/pets': { get: { responses: { 200: { description: 'ok' } } } } } }));
  const before = gitIn(root, 'status', '--porcelain', '--untracked-files=all').toString();
  const refusal = JSON.parse(await cli(s, root, ['stack', 'add', 'pets', '--base-url', 'https://pets.example.test', '--contract', 'contracts/origin.json'], 1));
  assert.equal(refusal.error.code, 'STACK_CONTRACT_INVALID');
  assert.equal(refusal.error.message, 'The contract filename conflicts with a stack metadata file.');
  assert.equal(gitIn(root, 'status', '--porcelain', '--untracked-files=all').toString(), before);
  assert.equal(existsSync(join(root, LAYOUT.collection)), false);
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

test('an import neither carries nor replaces a pending origin file, and says so', async t => {
  const s = scratch(t), source = repository(s, 'source'), here = repository(s, 'here');
  await cli(s, source, ['stack', 'add', 'billing', '--base-url', 'https://billing.example.test']);
  await cli(s, source, ['note', 'GET /users', 'Pages hold 20 users.', '--stack', 'billing']);
  const pending = `${JSON.stringify({ v: 1, derive_from: '.sannr/stacks/billing/stack.json' })}\n`;
  writeFileSync(originFile(source, 'billing'), pending);
  gitIn(source, 'add', '-A'); gitIn(source, 'commit', '-q', '-m', 'Billing stack with a pending origin');
  const url = pathToFileURL(source).href;
  const imported = JSON.parse(await cli(s, here, ['stack', 'import', url, '--stack', 'billing', '--json']));
  assert.deepEqual([imported.stacks[0].origin.state, imported.stacks[0].origin.reason], ['not_stored', 'SOURCE_ORIGIN_PENDING']);
  assert.equal(existsSync(originFile(here, 'billing')), false, 'the pending file is not copied');
  // A pending file here is left as it is and no origin is reported as imported.
  writeFileSync(originFile(source, 'billing'), `${JSON.stringify({ v: 1, origin: '0f0e0d0c-0b0a-4908-8706-050403020100' })}\n`);
  gitIn(source, 'commit', '-q', '-a', '-m', 'An origin');
  writeFileSync(originFile(here, 'billing'), pending);
  const again = JSON.parse(await cli(s, here, ['stack', 'import', url, '--stack', 'billing', '--json']));
  assert.equal(again.stacks[0].origin.state, 'kept_local');
  assert.equal(readFileSync(originFile(here, 'billing'), 'utf8'), pending);
});

// Every legacy layout `migrate` accepts: two clones that migrate, commit and
// write a note separately hold one derived origin; an unrelated repository with
// the same files holds another.
const LEGACY_STORE = { v: 0, api: { name: 'Pets' }, operations: {} };
const LEGACY_CONFIG = { v: 1, default: 'prod', environments: { prod: { baseUrl: 'https://pets.example.test' } } };
const PRIOR = 'apiclient';
const priorMarker = { kind: 'repo-api-layout', v: 1, product: PRIOR, collection: 'stacks' };
const LEGACY_LAYOUTS = {
  'root-level files': { [CONTEXT_BASENAME]: LEGACY_STORE, 'api-environments.json': LEGACY_CONFIG },
  'root-level hidden configuration only': { '.api-environments.json': LEGACY_CONFIG },
  'the single store in the current directory': { [LAYOUT.context]: LEGACY_STORE, [LAYOUT.environments]: LEGACY_CONFIG },
  'a single store under an earlier product directory': { [`.${PRIOR}/layout.json`]: priorMarker,
    [`.${PRIOR}/stacks/${PRIOR}.json`]: LEGACY_STORE, [`.${PRIOR}/config/api-environments.json`]: LEGACY_CONFIG },
  'named stacks under an earlier product directory': { [`.${PRIOR}/layout.json`]: priorMarker,
    [`.${PRIOR}/stacks/pets/stack.json`]: { v: 1, name: 'pets', default_environment: 'prod', environments: { prod: { baseUrl: 'https://pets.example.test' } } },
    [`.${PRIOR}/stacks/pets/${PRIOR}.json`]: { v: 0, api: { name: 'Pets' }, operations: {} } },
};
async function migratedOrigin(s, root) {
  await cli(s, root, ['migrate', '--json']);
  gitIn(root, 'add', '-A'); gitIn(root, 'commit', '-q', '-m', `Migrate ${root}`);
  const [stack] = Object.keys(await origins(s, root)).filter(name => name !== FEEDBACK_STACK_NAME);
  await cli(s, root, ['note', 'GET /pets', 'Pets are paged.', '--stack', stack]);
  return (await origins(s, root))[stack];
}
for (const [layout, files] of Object.entries(LEGACY_LAYOUTS)) {
  test(`two clones that migrate ${layout} separately hold the same origin, and an unrelated repository another`, async t => {
    const s = scratch(t);
    const seed = name => {
      const root = repository(s, name);
      for (const [path, value] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), `${JSON.stringify(value, null, 2)}\n`);
      }
      gitIn(root, 'add', '-A'); gitIn(root, 'commit', '-q', '-m', 'Legacy layout');
      return root;
    };
    const source = seed('source');
    const clones = ['one', 'two'].map(name => { gitIn(s.base, 'clone', '-q', source, name); return join(s.base, name); });
    const [one, two] = [await migratedOrigin(s, clones[0]), await migratedOrigin(s, clones[1])];
    assert.match(one, UUID);
    assert.equal(one[14], '8', 'derived, not random');
    assert.equal(two, one);
    const unrelated = await migratedOrigin(s, seed('unrelated'));
    assert.match(unrelated, UUID);
    assert.notEqual(unrelated, one);
  });
}

// When git cannot answer at migrate time, migrate stores no origin but records
// the source path, and a later write with git derives the value a migration
// with git stores: never one from each clone's own migration commit.
async function pendingThenDerived(s, clone, env) {
  await cli(s, clone, ['migrate', '--json'], 0, env);
  assert.equal((await origins(s, clone)).pets, null, 'nothing is stored while git cannot answer');
  gitIn(clone, 'add', '-A'); gitIn(clone, 'commit', '-q', '-m', `Migrate in ${clone}`);
}
function legacySource(s) {
  const root = repository(s, 'source');
  const write = (path, value) => writeFileSync(join(root, path), `${JSON.stringify(value, null, 2)}\n`);
  write(CONTEXT_BASENAME, LEGACY_STORE); write('api-environments.json', LEGACY_CONFIG);
  gitIn(root, 'add', '-A'); gitIn(root, 'commit', '-q', '-m', 'Legacy layout');
  writeFileSync(join(root, 'README.md'), 'A later commit, so a depth-1 clone lacks the first.\n');
  gitIn(root, 'add', '-A'); gitIn(root, 'commit', '-q', '-m', 'Later');
  return root;
}
async function fullCloneOrigin(s, source) {
  gitIn(s.base, 'clone', '-q', source, 'full');
  await cli(s, join(s.base, 'full'), ['migrate', '--json']);
  return (await origins(s, join(s.base, 'full'))).pets;
}

test('two clones that migrate with no git on PATH store no origin, and later writes with git give both the origin a migration with git stores', async t => {
  const s = scratch(t), source = legacySource(s);
  const expected = await fullCloneOrigin(s, source);
  assert.match(expected, UUID);
  const noGit = join(s.base, 'no-git-path'); mkdirSync(noGit);
  const clones = ['one', 'two'].map(name => { gitIn(s.base, 'clone', '-q', source, name); return join(s.base, name); });
  for (const clone of clones) await pendingThenDerived(s, clone, { PATH: noGit });
  for (const clone of clones) await cli(s, clone, ['note', 'GET /pets', 'Pets are paged.', '--stack', 'pets']);
  for (const clone of clones) assert.equal((await origins(s, clone)).pets, expected);
});

test('two shallow clones that migrate store no origin, and once unshallowed a later write gives both the origin a full clone stores', async t => {
  const s = scratch(t), source = legacySource(s);
  const expected = await fullCloneOrigin(s, source);
  const clones = ['one', 'two'].map(name => { gitIn(s.base, 'clone', '-q', '--depth', '1', pathToFileURL(source).href, name); return join(s.base, name); });
  for (const clone of clones) await pendingThenDerived(s, clone);
  await cli(s, clones[0], ['note', 'GET /pets', 'Still shallow.', '--stack', 'pets']);
  assert.equal((await origins(s, clones[0])).pets, null, 'a write while still shallow stores nothing');
  for (const clone of clones) {
    gitIn(clone, 'fetch', '-q', '--unshallow');
    await cli(s, clone, ['note', 'GET /pets', 'Pets are paged.', '--stack', 'pets', '--alongside']);
    assert.equal((await origins(s, clone)).pets, expected);
  }
});

test('two clones whose only difference is a global git configuration that follows renames store the same origin for a stack.json that reached its path by a rename', async t => {
  const s = scratch(t), source = repository(s, 'source'), scratchStack = repository(s, 'scratch-stack');
  // The stack's files are first committed at another path and then renamed
  // into place, as an earlier build's layout move leaves them.
  await cli(s, scratchStack, ['stack', 'add', 'pets', '--base-url', 'https://pets.example.test']);
  const folder = join(scratchStack, LAYOUT.collection, 'pets');
  mkdirSync(join(source, 'parked', 'pets'), { recursive: true });
  for (const file of ['stack.json', CONTEXT_BASENAME]) writeFileSync(join(source, 'parked', 'pets', file), readFileSync(join(folder, file)));
  gitIn(source, 'add', '-A'); gitIn(source, 'commit', '-q', '-m', 'Stack at an earlier path');
  mkdirSync(join(source, LAYOUT.collection), { recursive: true });
  gitIn(source, 'mv', join('parked', 'pets'), join(LAYOUT.collection, 'pets'));
  gitIn(source, 'commit', '-q', '-m', 'Move the stack into place');
  const hostile = join(s.base, 'hostile.gitconfig');
  writeFileSync(hostile, '[log]\n\tfollow = true\n\tshowRoot = false\n\tmailmap = true\n\tdecorate = full\n[diff]\n\trenames = copies\n\trenameLimit = 100000\n[color]\n\tui = always\n[core]\n\tpager = less\n');
  const clones = ['plain', 'hostile'].map(name => { gitIn(s.base, 'clone', '-q', source, name); return join(s.base, name); });
  const envs = [{}, { GIT_CONFIG_GLOBAL: hostile }];
  for (const [index, clone] of clones.entries()) await cli(s, clone, ['note', 'GET /pets', 'Pets are paged.', '--stack', 'pets'], 0, envs[index]);
  const [plain, followed] = [await origins(s, clones[0]), await origins(s, clones[1], envs[1])];
  assert.match(plain.pets, UUID);
  assert.equal(plain.pets[14], '8', 'derived, not random');
  assert.equal(followed.pets, plain.pets);
});
