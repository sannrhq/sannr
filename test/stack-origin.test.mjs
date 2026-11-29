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
import { fileURLToPath } from 'node:url';
import { LAYOUT } from '../lib/layout.mjs';
import { FEEDBACK_STACK_NAME, HOME_ENV_NAME } from '../lib/brand.mjs';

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
async function cli(s, root, args, expected = 0) {
  const child = spawn(process.execPath, [join(ROOT, 'bin/cli.mjs'), ...args], { cwd: root, env: s.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', bytes => stdout += bytes); child.stderr.on('data', bytes => stderr += bytes);
  const timer = setTimeout(() => child.kill(), 60_000);
  const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  clearTimeout(timer);
  assert.equal(exit, expected, `${args.join(' ')}\n${stdout}${stderr}`);
  return expected ? stderr || stdout : stdout;
}
const origins = async (s, root) => Object.fromEntries(JSON.parse(await cli(s, root, ['stacks', '--json'])).stacks.map(row => [row.name, row.origin]));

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
