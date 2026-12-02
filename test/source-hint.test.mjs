import './helpers/isolated-home.mjs';
// A file is named as where an operation is defined or called only when the
// current source scan found it there. The file chosen by name at setup
// (source_file) is written only for a stack whose API this repository serves,
// and no reader shows it as a code location. Every case builds its own
// consumer repository: an upstream contract, a client of it, and a small
// server of the repository's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENV_PREFIX, HOME_ENV_NAME } from '../lib/brand.mjs';
import { LAYOUT } from '../lib/layout.mjs';
import { readSurvey, SURVEY_FILE } from '../lib/survey.mjs';
import { canonicalSurveyJson, createSurveySnapshot } from '../lib/survey-model.mjs';
import { servedHere, sourceHints, stackBinding } from '../lib/code-locations.mjs';
import { workbenchHandlers } from '../lib/workbench-engine.mjs';
import { loadWorkbenchPage } from './helpers/workbench-dom.mjs';

const CLI = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));
const ok = { responses: { 200: { description: 'ok' } } };
const UPSTREAM = { openapi: '3.0.3', info: { title: 'Rollouts', version: '1' }, paths: {
  '/health': { get: ok }, '/rollouts': { get: ok, post: ok }, '/rollouts/{id}': { get: ok },
  '/rollouts/{id}/activate': { post: ok }, '/rollouts/{id}/cancel': { post: ok } } };
const OWN = { openapi: '3.0.3', info: { title: 'Console', version: '1' }, paths: { '/health': { get: ok }, '/sites/{id}': { get: ok } } };
const UPSTREAM_OPS = ['GET /health', 'GET /rollouts', 'POST /rollouts', 'GET /rollouts/{id}', 'POST /rollouts/{id}/activate', 'POST /rollouts/{id}/cancel'];
const CALLED = ['GET /rollouts', 'GET /rollouts/{id}'];
// How the starting head stored the hint for the upstream stack.
const OLD_HINTS = Object.fromEntries(UPSTREAM_OPS.map(op => [op, op === 'GET /health' ? 'src/server.mjs' : 'src/rollouts.mjs']));

const write = (root, file, value) => {
  const target = join(root, file); mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
};
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const store = (root, stack) => json(join(root, LAYOUT.collection, stack, 'sannr.json'));
const hintsOf = (root, stack) => Object.fromEntries(Object.entries(store(root, stack).operations).map(([op, entry]) => [op, entry.source_file]));
const git = (root, args, env = {}) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { cwd: root, stdio: 'ignore', env: { ...process.env, ...env } });

// The consumer repository. own: its own contract at the root. base: the
// upstream base URL its client calls.
function repo(t, { own = false, ownServers, base = 'http://127.0.0.1:9' } = {}) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'source-hint-'))), root = join(parent, 'repo'), home = join(parent, 'home');
  mkdirSync(root); mkdirSync(home);
  const owned = key => key === 'HOME' || key.startsWith('API_') || key.startsWith(`${ENV_PREFIX}_`);
  const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => owned(key)));
  for (const key of Object.keys(process.env)) if (owned(key)) delete process.env[key];
  process.env.HOME = home; process.env[HOME_ENV_NAME] = join(home, '.state');
  t.after(() => { for (const key of Object.keys(process.env)) if (owned(key)) delete process.env[key];
    Object.assign(process.env, previous); rmSync(parent, { recursive: true, force: true }); });
  write(root, 'package.json', '{"name":"console","private":true,"type":"module"}\n');
  write(root, 'upstream/rollouts.json', UPSTREAM);
  write(root, 'src/app.mjs', 'export function createApp() { const routes = []; return { get: (path, handler) => routes.push({ path, handler }), listen() {} }; }\n');
  write(root, 'src/server.mjs', ['// The console\'s own small service. These two routes are its own.',
    '// It has nothing to do with the upstream Rollouts service.', 'import { createApp } from "./app.mjs";', '', 'const app = createApp();', '',
    'app.get("/health", async () => ({ status: "ok" }));', '', 'app.get("/sites/:id", async ({ params }) => ({ id: params.id }));', '',
    'app.listen(4810, "127.0.0.1");', ''].join('\n'));
  write(root, 'src/rollouts.mjs', ['// Client for the upstream Rollouts service. It calls two operations and defines no route.',
    `const ROLLOUTS_URL = process.env.ROLLOUTS_URL ?? "${base}";`, '',
    'export async function listRollouts() {', '  const response = await fetch(`${ROLLOUTS_URL}/rollouts`);', '  return response.json();', '}', '',
    'export async function getRollout(id) {', '  const response = await fetch(`${ROLLOUTS_URL}/rollouts/${encodeURIComponent(id)}`);', '  return response.json();', '}', ''].join('\n'));
  if (own) write(root, 'openapi.json', { ...OWN, ...(ownServers ? { servers: [{ url: ownServers }] } : {}) });
  git(root, ['init', '-q']); git(root, ['add', '-A']); git(root, ['commit', '-q', '-m', 'fixture']);
  const env = { PATH: process.env.PATH, HOME: home, [HOME_ENV_NAME]: join(home, '.state'), API_ALLOW_WRITES: '0', NO_COLOR: '1' };
  const cli = (...args) => {
    const run = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  };
  const must = (...args) => { const run = cli(...args); assert.equal(run.status, 0, `${args.join(' ')}\n${run.stdout}\n${run.stderr}`); return run.stdout; };
  const cliAsync = async (...args) => (await promisify(execFile)(process.execPath, [CLI, ...args], { cwd: root, env, encoding: 'utf8', timeout: 60000 })).stdout;
  return { root, env, cli, must, cliAsync };
}
const addUpstream = (f, base = 'http://127.0.0.1:9') => f.must('stack', 'add', 'rollouts', '--contract', 'upstream/rollouts.json', '--base-url', base);
// A store that holds the hint as the starting head wrote it.
function oldHints(root) {
  const file = join(root, LAYOUT.collection, 'rollouts', 'sannr.json'), ctx = json(file);
  for (const [op, hint] of Object.entries(OLD_HINTS)) ctx.operations[op].source_file = hint;
  writeFileSync(file, `${JSON.stringify(ctx, null, 2)}\n`);
}
// A survey as the starting head wrote it: the hint as a definition reference
// in state remembered on the four uncalled operations and the upstream health.
function olderSurvey(root) {
  const saved = readSurvey(root); assert.equal(saved.state, 'ready');
  const snapshot = structuredClone(saved.snapshot);
  for (const node of snapshot.nodes) if (node.kind === 'operation' && node.stack === 'rollouts' && !CALLED.includes(node.operation))
    node.references.push({ file: OLD_HINTS[node.operation], kind: 'definition', state: 'remembered' });
  const rebuilt = createSurveySnapshot({ nodes: snapshot.nodes, relationships: snapshot.relationships, unresolved: snapshot.unresolved,
    coverage: snapshot.coverage, source: snapshot.source, scanner: snapshot.scanner }, { now: '2026-12-01T12:00:00.000Z' });
  writeFileSync(join(root, SURVEY_FILE), canonicalSurveyJson(rebuilt));
  assert.ok(readSurvey(root).snapshot.nodes.some(node => node.references?.some(ref => ref.state === 'remembered')));
}
const codeOf = (f, op, stack = 'rollouts') => JSON.parse(f.must('show', '--stack', stack, op, '--json')).code;
const locations = code => [...(code?.defined_in ?? []), ...(code?.called_from ?? [])];

// Part 1: readers.

test('a stored hint is shown as a code location by no reader; a scanned call keeps its file and line', t => {
  const f = repo(t); addUpstream(f); oldHints(f.root);
  const activate = 'POST /rollouts/{id}/activate';
  const human = f.must('show', '--stack', 'rollouts', activate, '--human');
  // One line that says there are none: not a bare heading, and no location line.
  assert.match(human, /^Code locations: .*\bnone\b/mu);
  assert.doesNotMatch(human, /^Code locations \(declared by code/mu, 'no bare heading');
  assert.doesNotMatch(human, /^\s*(?:defined_in|called_from):/mu);
  const shown = JSON.parse(f.must('show', '--stack', 'rollouts', activate, '--json'));
  assert.deepEqual(locations(shown.code), []);
  assert.equal(shown.source_file, 'src/rollouts.mjs', 'show --json keeps the stored field as it is');
  assert.deepEqual(locations(codeOf(f, 'GET /health')), [], 'the repository server is not where the upstream health lives');
  const called = codeOf(f, 'GET /rollouts/{id}');
  assert.deepEqual(called.defined_in, []);
  assert.deepEqual(called.called_from.map(row => [row.file, row.line]), [['src/rollouts.mjs', 10]]);
  const map = JSON.parse(f.must('map', '--json'));
  assert.ok(!JSON.stringify(map.code).includes('stored-source-file'));
  // The map and view pages name no definition and no stored source.
  for (const [command, out] of [['map', 'map.html'], ['view', 'view.html']]) {
    f.must(command, ...(command === 'map' ? ['.'] : []), '--out', out);
    const page = readFileSync(join(f.root, out), 'utf8');
    assert.ok(!page.includes('Defined in \u2014 declared by code'), command);
    assert.ok(!/remembered location|not found at the working tree|Source: src\//u.test(page), command);
  }
  f.must('survey', 'generate');
  const nodes = readSurvey(f.root).snapshot.nodes;
  const op = name => nodes.find(node => node.kind === 'operation' && node.stack === 'rollouts' && node.operation === name);
  assert.deepEqual(op(activate).references, []);
  assert.deepEqual(op('GET /health').references, []);
  assert.deepEqual(op('GET /rollouts/{id}').references.map(ref => [ref.file, ref.line, ref.state]), [['src/rollouts.mjs', 10, 'current']]);
  assert.ok(nodes.every(node => (node.references ?? []).every(ref => ref.state === 'current')));
  assert.ok(nodes.filter(node => node.kind === 'file').every(node => node.state === 'current'));
});

test('a request carries known.code only for locations the scan found', async t => {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(request.url === '/health' ? '{"status":"ok"}' : '{"data":[]}');
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const f = repo(t, { base }); addUpstream(f, base); oldHints(f.root);
  const request = async path => JSON.parse(await f.cliAsync('request', 'GET', path, '--stack', 'rollouts', '--expect-status', '200'));
  const health = await request('/health');
  assert.equal(health.ok, true, JSON.stringify(health));
  assert.equal(health.known?.code, undefined, 'no scanned location, so no known.code');
  const one = await request('/rollouts/r1');
  assert.deepEqual(Object.keys(one.known.code).filter(key => !['basis', 'bytes', 'omitted'].includes(key)), ['called_from']);
  assert.deepEqual(one.known.code.called_from, ['src/rollouts.mjs:10']);
});

test('the Map and map counts use scanned locations only, for a new survey and an older one', async t => {
  const f = repo(t); addUpstream(f); oldHints(f.root);
  const map = JSON.parse(f.must('map', '--json'));
  assert.equal(map.code.summary.defined_locations, 0);
  assert.deepEqual(map.code.unmatched.operations.filter(row => row.stack === 'rollouts').map(row => row.operation).sort(),
    UPSTREAM_OPS.filter(op => !CALLED.includes(op)).sort());
  f.must('survey', 'generate');
  const check = async label => {
    const drawn = await workbenchHandlers(f.root).surveyMap.run({});
    const stack = drawn.stacks.find(row => row.name === 'rollouts');
    assert.deepEqual([stack.total, stack.referenced, stack.vendor], [6, 2, false], label);
    assert.deepEqual(drawn.files ?? [], [], `${label}: no file box`);
    assert.ok(drawn.operations.every(op => op.file === null), `${label}: no Defined in file`);
  };
  await check('survey from this build');
  olderSurvey(f.root);
  await check('survey an older build wrote');
});

test('an importing repository whose only match is a stored hint draws a vendor stack', async t => {
  const f = repo(t);
  rmSync(join(f.root, 'src'), { recursive: true });
  write(f.root, 'lib/rollouts.js', 'export const label = "Rollouts";\n');
  addUpstream(f);
  const file = join(f.root, LAYOUT.collection, 'rollouts', 'sannr.json'), ctx = json(file);
  for (const op of UPSTREAM_OPS) if (op !== 'GET /health') ctx.operations[op].source_file = 'lib/rollouts.js';
  writeFileSync(file, `${JSON.stringify(ctx, null, 2)}\n`);
  f.must('survey', 'generate');
  const drawn = await workbenchHandlers(f.root).surveyMap.run({});
  const stack = drawn.stacks.find(row => row.name === 'rollouts');
  assert.deepEqual([stack.referenced, stack.vendor], [0, true]);
  assert.equal(drawn.operations.filter(op => op.stack === 'rollouts').length, 0, 'operations hidden');
  olderSurvey(f.root);
  const older = (await workbenchHandlers(f.root).surveyMap.run({})).stacks.find(row => row.name === 'rollouts');
  assert.deepEqual([older.referenced, older.vendor], [0, true], 'also for a survey an older build wrote');
});

test('the prompts name a handler only from a current definition in the survey', async t => {
  const f = repo(t, { own: true });
  f.must('init'); addUpstream(f); oldHints(f.root);
  f.must('note', 'GET /health', 'Upstream health answers with a status field.', '--stack', 'rollouts', '--by', 'Fixture agent', '--actor', 'agent');
  f.must('note', 'GET /health', 'The console health answers with a status field.', '--stack', 'console', '--by', 'Fixture agent', '--actor', 'agent');
  f.must('survey', 'generate');
  const handlers = workbenchHandlers(f.root), page = loadWorkbenchPage(handlers);
  await page.settle(60);
  const index = await handlers.workbench.run({});
  const prompts = async stack => {
    const note = index.notes.find(row => row.stack === stack && row.operation === 'GET /health');
    const detail = await handlers.note.run({ stack, operation: 'GET /health', note_id: note.note_id });
    assert.equal(detail.contract.source_file, undefined, 'the note detail does not return the stored field');
    const op = await handlers.operationView.run({ stack, operation: 'GET /health' });
    assert.equal(op.contract.source_file, undefined, 'the operation view does not return the stored field');
    return [page.context.verifyPrompt(note, detail, detail.evidence[0]), page.context.firstNotePrompt({ stack, operation: 'GET /health' }, op)];
  };
  for (const text of await prompts('rollouts')) assert.doesNotMatch(text, /Handler:/u);
  for (const text of await prompts('console')) assert.match(text, /^Handler: src\/server\.mjs\.$/mu);
  // A survey an older build wrote: a remembered reference names no handler.
  olderSurvey(f.root);
  const op = await handlers.operationView.run({ stack: 'rollouts', operation: 'POST /rollouts/{id}/activate' });
  assert.equal(op.file ?? null, null);
  assert.doesNotMatch(page.context.firstNotePrompt({ stack: 'rollouts', operation: 'POST /rollouts/{id}/activate' }, op), /Handler:/u);
});

// Part 2: writers.

test('a stack this repository does not serve stores no hint, from stack add or stack import', t => {
  const f = repo(t); addUpstream(f);
  assert.deepEqual(hintsOf(f.root, 'rollouts'), Object.fromEntries(UPSTREAM_OPS.map(op => [op, null])));
  // stack import into a repository with an unrelated lib/rollouts.js.
  const g = repo(t);
  rmSync(join(g.root, 'src'), { recursive: true });
  write(g.root, 'lib/rollouts.js', 'export const label = "Rollouts";\n');
  g.must('stack', 'import', f.root, '--stack', 'rollouts');
  assert.deepEqual(hintsOf(g.root, 'rollouts'), Object.fromEntries(UPSTREAM_OPS.map(op => [op, null])));
});

test('init and connect on the repository\'s own contract store the file the scan found, and the receipt counts it', t => {
  for (const command of ['init', 'connect']) {
    const f = repo(t, { own: true });
    const out = f.must(command, ...(command === 'connect' ? ['--json'] : []));
    if (command === 'init') assert.equal(JSON.parse(out).source_mapped, '2/2');
    const stack = JSON.parse(f.must('stacks', '--json')).stacks[0].name;
    assert.deepEqual(hintsOf(f.root, stack), { 'GET /health': 'src/server.mjs', 'GET /sites/{id}': 'src/server.mjs' }, command);
  }
});

test('an existing single store still gets the hint for its own contract when only a base URL is configured', t => {
  const cases = [
    ['a base URL from the environment', () => {}, { API_BASE_URL: 'http://127.0.0.1:9' }],
    ['a base URL from the environments file', root => write(root, LAYOUT.environments, { v: 1, default: 'local', environments: { local: { baseUrl: 'http://127.0.0.1:9' } } }), {}],
  ];
  for (const [label, prepare, extra] of cases) {
    const f = repo(t, { own: true }), file = join(f.root, LAYOUT.collection, 'sannr.json');
    write(f.root, join(LAYOUT.collection, 'sannr.json'), { v: 1, api: { name: 'Console', contract: 'openapi.json', contract_digest: null }, operations: {} });
    prepare(f.root); Object.assign(f.env, extra);
    assert.equal(JSON.parse(f.must('init')).source_mapped, '2/2', label);
    assert.deepEqual(Object.fromEntries(Object.entries(json(file).operations).map(([op, entry]) => [op, entry.source_file])),
      { 'GET /health': 'src/server.mjs', 'GET /sites/{id}': 'src/server.mjs' }, label);
  }
});

test('its own contract and an upstream stack in one repository', t => {
  const f = repo(t, { own: true });
  f.must('init'); addUpstream(f);
  const own = codeOf(f, 'GET /health', 'console');
  assert.deepEqual(own.defined_in.map(row => [row.file, row.line]), [['src/server.mjs', 7]]);
  assert.deepEqual(locations(codeOf(f, 'GET /health')), []);
  assert.equal(hintsOf(f.root, 'rollouts')['GET /health'], null);
  // The served-here test, applied directly.
  const binding = folder => stackBinding(join(f.root, LAYOUT.collection, folder), json(join(f.root, LAYOUT.collection, folder, 'stack.json')));
  assert.equal(servedHere(f.root, binding('rollouts')), null);
  const served = servedHere(f.root, binding('console'));
  assert.equal(served.directory, f.root);
  assert.deepEqual([...served.definitions.get('GET /health')], ['src/server.mjs']);
});

test('the scan\'s own definition beats the name score', t => {
  const f = repo(t, { own: true });
  write(f.root, 'openapi.json', { ...OWN, paths: { ...OWN.paths, '/rollouts/summary': { get: ok } } });
  write(f.root, 'src/routes/summary.mjs', 'import { Router } from "express";\n\nexport const summaryRouter = Router();\n\nsummaryRouter.get("/summary", (request, response) => response.json({ total: 0 }));\n');
  write(f.root, 'src/server.mjs', `${readFileSync(join(f.root, 'src/server.mjs'), 'utf8')}import { summaryRouter } from "./routes/summary.mjs";\napp.use("/rollouts", summaryRouter);\n`);
  f.must('init');
  const stack = JSON.parse(f.must('stacks', '--json')).stacks[0].name;
  assert.equal(hintsOf(f.root, stack)['GET /rollouts/summary'], 'src/routes/summary.mjs');
  assert.deepEqual(codeOf(f, 'GET /rollouts/summary', stack).defined_in.map(row => row.file), ['src/routes/summary.mjs']);
  // The one writer, called directly with the same binding.
  const folder = join(f.root, LAYOUT.collection, stack), binding = stackBinding(folder, json(join(folder, 'stack.json')));
  assert.equal(sourceHints(f.root, binding, [{ op: 'GET /rollouts/summary', path: '/rollouts/summary' }]).get('GET /rollouts/summary'), 'src/routes/summary.mjs');
});

test('after learn, a commit to the hinted file grades only the served stack suspect', async t => {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(request.url === '/health' ? '{"status":"ok"}' : '{"data":[]}');
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const f = repo(t, { own: true, ownServers: base, base });
  f.must('init'); addUpstream(f, base);
  git(f.root, ['add', '-A']); git(f.root, ['commit', '-q', '-m', 'setup']);
  await f.cliAsync('learn', '--stack', 'console');
  await f.cliAsync('learn', '--stack', 'rollouts');
  const grade = (stack, op) => JSON.parse(f.must('show', '--stack', stack, op, '--json'));
  assert.equal(grade('console', 'GET /health').confidence, 'verified');
  assert.equal(grade('rollouts', 'GET /health').confidence, 'verified');
  write(f.root, 'src/server.mjs', `${readFileSync(join(f.root, 'src/server.mjs'), 'utf8')}// changed after learn\n`);
  const later = new Date(Date.now() + 3600_000).toISOString();
  git(f.root, ['commit', '-q', '-am', 'server change'], { GIT_AUTHOR_DATE: later, GIT_COMMITTER_DATE: later });
  const own = grade('console', 'GET /health');
  assert.equal(own.confidence, 'suspect');
  assert.ok(own.why.some(reason => /src\/server\.mjs changed 1 time since/u.test(reason)), own.why.join('; '));
  const upstream = grade('rollouts', 'GET /health');
  assert.equal(upstream.confidence, 'verified');
  assert.ok(!upstream.why.some(reason => reason.includes('src/server.mjs')), upstream.why.join('; '));
});

test('the store keeps its fields, and an empty repository or one with no source answers as before', t => {
  const f = repo(t); addUpstream(f);
  for (const entry of Object.values(store(f.root, 'rollouts').operations))
    assert.deepEqual(Object.keys(entry).filter(key => !key.startsWith('note')).sort(),
      ['contract_digest', 'effect', 'fields', 'shape_hash', 'source_file', 'status_codes', 'verified_at']);
  // The emptiest repository: nothing set up.
  const empty = repo(t);
  for (const dir of ['src', 'upstream']) rmSync(join(empty.root, dir), { recursive: true });
  assert.match(empty.cli('map', '--json').stdout + empty.cli('map', '--json').stderr, /NO_API_FOUND/u);
  assert.match(empty.cli('show', 'GET /health').stderr + empty.cli('show', 'GET /health').stdout, /NO_CONTEXT/u);
  empty.must('survey', 'generate');
  // One stack and no source files.
  const bare = repo(t);
  rmSync(join(bare.root, 'src'), { recursive: true });
  addUpstream(bare);
  assert.deepEqual(hintsOf(bare.root, 'rollouts'), Object.fromEntries(UPSTREAM_OPS.map(op => [op, null])));
  assert.match(bare.must('show', '--stack', 'rollouts', 'GET /health', '--human'), /^Code locations: .*\bnone\b/mu);
  bare.must('survey', 'generate');
  const bareMap = JSON.parse(bare.must('map', '--json'));
  assert.equal(bareMap.code?.summary.defined_locations ?? 0, 0);
  assert.ok(!JSON.stringify(bareMap).includes('stored-source-file'));
});
