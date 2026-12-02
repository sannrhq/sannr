// `export postman` — a suite back out as a Postman Collection v2.1 file.
//
// One test per acceptance scenario, each through the real CLI in a temporary
// project. Export itself sends nothing: it reads committed files only. The
// round trips with environment files also run the imported suites, against a
// server in this process on the loopback address.
//
//   node --test --test-timeout=60000 test/export-postman.test.mjs

import './helpers/isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { LAYOUT } from '../lib/layout.mjs';
import { secretIn } from '../lib/verdicts.mjs';

const CLI = resolve('bin/cli.mjs');
const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

// A project is a plain directory: outside a Git checkout the CLI uses the
// working directory as the project root, which is the boundary under test.
function project(t) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'export-postman-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'project');
  mkdirSync(root);
  return { parent, root };
}
function run(root, ...args) { return runWith({}, root, ...args); }
function runWith(extra, root, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('API_')));
  return spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env: { ...env, NO_COLOR: '1', ...extra } });
}
function saveSuite(root, name, requests) {
  const file = join(root, `${name}.suite-input.json`);
  writeFileSync(file, JSON.stringify({ v: 2, requests }));
  const saved = run(root, 'suite', 'save', name, file);
  assert.equal(saved.status, 0, saved.stderr);
  rmSync(file);
}
const errorCode = result => JSON.parse(result.stderr).error.code;
const requestsIn = items => items.flatMap(item => Array.isArray(item.item) ? requestsIn(item.item) : [item]);

// The required fields and enumerations of the published Collection v2.1.0
// schema, for the parts an export writes. Not a general schema validator.
function assertCollectionStructure(collection) {
  assert.equal(collection.info.schema, SCHEMA);
  assert.equal(typeof collection.info.name, 'string');
  assert.ok(Array.isArray(collection.item));
  const auth = block => {
    assert.ok(['apikey', 'awsv4', 'basic', 'bearer', 'digest', 'edgegrid', 'hawk', 'noauth', 'oauth1', 'oauth2', 'ntlm'].includes(block.type));
    for (const attribute of block[block.type] ?? []) assert.equal(typeof attribute.key, 'string');
  };
  const walk = items => {
    for (const item of items) {
      assert.equal(typeof item.name, 'string');
      if (Array.isArray(item.item)) { assert.equal(item.request, undefined); walk(item.item); continue; }
      const { request } = item;
      assert.equal(typeof request.method, 'string');
      assert.equal(typeof request.url.raw, 'string');
      assert.ok(request.url.host.every(part => typeof part === 'string'));
      assert.ok(request.url.path.every(part => typeof part === 'string'));
      for (const pair of [...request.header, ...(request.url.query ?? []), ...(request.body?.urlencoded ?? [])]) {
        assert.equal(typeof pair.key, 'string'); assert.equal(typeof pair.value, 'string');
      }
      if (request.body) assert.ok(['raw', 'urlencoded', 'formdata', 'file', 'graphql'].includes(request.body.mode));
      if (request.body?.mode === 'raw') assert.equal(typeof request.body.raw, 'string');
      if (request.auth) auth(request.auth);
      for (const event of item.event ?? []) {
        assert.equal(typeof event.listen, 'string');
        assert.ok(event.script.exec.every(line => typeof line === 'string'));
      }
    }
  };
  walk(collection.item);
  if (collection.auth) auth(collection.auth);
  for (const variable of collection.variable ?? []) assert.equal(typeof variable.key, 'string');
}

test('MIG-3-01: a suite with path and query inputs, a JSON body, a form body and assertions exports as Collection v2.1', t => {
  const { root } = project(t);
  saveSuite(root, 'orders', [
    { id: 'orders/get-order', method: 'GET', path: '/orders/{orderId}', params: { expand: '{expand}', limit: 5 }, headers: { Accept: 'application/json' }, body: null,
      expect: [{ status: 200 }, { json: 'data.id', exists: true }, { json: 'data.state', equals: 'open' }, { header: 'Content-Type', exists: true }] },
    { id: 'orders/create-order', method: 'POST', path: '/orders', body: { title: '{title}', quantity: 2, options: { gift: true } }, auth: 'bearer:ORDERS_TOKEN',
      expect: [{ status: 201 }, { json: 'data.quantity', type: 'number' }] },
    { id: 'sessions/open', method: 'POST', path: '/sessions', body_type: 'form', body: { grant: 'device', device: '{deviceId}' }, auth: 'bearer:ORDERS_TOKEN',
      expect: [{ status: true, gt: 199, lt: 300 }] },
  ]);

  const result = run(root, 'export', 'postman', '--suite', 'orders', '--out', 'orders.postman_collection.json', '--json');
  assert.equal(result.status, 0, result.stderr);
  const printed = JSON.parse(result.stdout);
  assert.equal(printed.wrote, join(root, 'orders.postman_collection.json'));
  assert.deepEqual({ items: printed.report.counts.items, written: printed.report.counts.written, left_out: printed.report.counts.left_out }, { items: 3, written: 3, left_out: 0 });

  const collection = JSON.parse(readFileSync(printed.wrote, 'utf8'));
  assertCollectionStructure(collection);
  assert.equal(collection.info.name, 'orders');
  // Folders are rebuilt from the step identifiers.
  assert.deepEqual(collection.item.map(folder => [folder.name, folder.item.map(item => item.name)]),
    [['orders', ['get-order', 'create-order']], ['sessions', ['open']]]);
  const [get, create, open] = requestsIn(collection.item);

  // Path and query inputs are variables on a base-URL variable, never values.
  assert.equal(get.request.method, 'GET');
  assert.equal(get.request.url.raw, '{{baseUrl}}/orders/{{orderId}}?expand={{expand}}&limit=5');
  assert.deepEqual(get.request.url.host, ['{{baseUrl}}']);
  assert.deepEqual(get.request.url.path, ['orders', '{{orderId}}']);
  assert.deepEqual(get.request.url.query, [{ key: 'expand', value: '{{expand}}' }, { key: 'limit', value: '5' }]);
  assert.deepEqual(get.request.header, [{ key: 'Accept', value: 'application/json' }]);
  assert.deepEqual(collection.variable.map(variable => variable.key).sort(), ['baseUrl', 'deviceId', 'expand', 'orderId', 'title']);
  assert.ok(collection.variable.every(variable => variable.value === ''), 'variables are declared with no value');

  // A JSON body is raw JSON; a form body is urlencoded pairs. A null body is
  // no body, as it is for the suite runner.
  assert.equal(get.request.body, undefined);
  assert.equal(create.request.body.mode, 'raw');
  assert.deepEqual(create.request.body.options, { raw: { language: 'json' } });
  assert.deepEqual(JSON.parse(create.request.body.raw), { title: '{{title}}', quantity: 2, options: { gift: true } });
  assert.deepEqual(open.request.body, { mode: 'urlencoded', urlencoded: [{ key: 'grant', value: 'device' }, { key: 'device', value: '{{deviceId}}' }] });

  // Assertions are test scripts; the credential reference is a variable name.
  const script = item => item.event.find(event => event.listen === 'test').script.exec.join('\n');
  assert.ok(script(get).includes('pm.response.to.have.status(200)'));
  assert.ok(script(get).includes('pm.expect(pm.response.json().data.state).to.eql("open")'));
  assert.ok(script(create).includes('pm.expect(pm.response.json().data.quantity).to.be.a("number")'));
  assert.ok(script(open).includes('pm.expect(pm.response.code).to.be.above(199)'));
  assert.equal(get.request.auth, undefined);
  assert.deepEqual(create.request.auth, { type: 'bearer', bearer: [{ key: 'token', value: '{{ORDERS_TOKEN}}', type: 'string' }] });
  assert.deepEqual(printed.report.credential_variables, ['ORDERS_TOKEN']);
});

// A collection as Postman writes one: folders, a base-URL variable with a value,
// declared and constant variables, inherited and per-request auth, the
// assertion forms the importer translates, a saved example and one request
// with nothing to assert.
const sourceCollection = () => {
  const test = (...lines) => [{ listen: 'test', script: { type: 'text/javascript', exec: lines } }];
  const url = (path, query) => ({ raw: `{{baseUrl}}${path}${query ? `?${query.map(entry => `${entry.key}=${entry.value}`).join('&')}` : ''}`,
    host: ['{{baseUrl}}'], path: path.split('/').slice(1), ...(query ? { query } : {}) });
  return {
    info: { name: 'Round Trip', schema: SCHEMA },
    auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{accessToken}}', type: 'string' }] },
    variable: [{ key: 'baseUrl', value: 'https://orders.example.test' }, { key: 'orderId', value: '' }, { key: 'expand', value: '' },
      { key: 'title', value: '' }, { key: 'region', value: 'north' }],
    item: [
      { name: 'Orders', item: [
        { name: 'Get order', request: { method: 'GET', header: [{ key: 'Accept', value: 'application/json' }],
          url: url('/orders/{{orderId}}', [{ key: 'expand', value: '{{expand}}' }, { key: 'region', value: '{{region}}' }]) },
          event: test('pm.test("status", function () { pm.response.to.have.status(200); });',
            'pm.test("shape", function () {', '  const body = pm.response.json();', '  pm.expect(body.data.id).to.exist;',
            '  pm.expect(body.data.items[0].sku).to.be.a("string");', '  pm.expect(body.data.state).to.eql("open");',
            '  pm.expect(body.data.archived).to.not.eql(true);', '  pm.expect(body.data.deleted_at).to.not.exist;',
            '  pm.expect(body.data).to.have.property("total-cents");', '});',
            'pm.test("headers", function () {', '  pm.response.to.have.header("Content-Type");',
            '  pm.expect(pm.response.headers.get("Content-Type")).to.include("application/json");',
            '  pm.expect(pm.response.headers.get("X-Region")).to.eql("north");', '});') },
        { name: 'Create order', request: { method: 'POST', header: [{ key: 'Content-Type', value: 'application/json' }],
          body: { mode: 'raw', raw: JSON.stringify({ title: '{{title}}', quantity: 2, options: { gift: true, tags: ['a', 'b'] } }), options: { raw: { language: 'json' } } },
          url: url('/orders') },
          event: test('pm.test("created", function () {', '  pm.expect(pm.response.code).to.be.above(199);', '  pm.expect(pm.response.code).to.be.below(300);',
            '  pm.expect(pm.response.json().data.quantity).to.eql(2);', '});') },
      ] },
      { name: 'Status', item: [
        { name: 'Health', request: { method: 'GET', auth: { type: 'noauth' }, header: [], url: url('/health') },
          event: test('pm.test("up", function () { pm.expect(pm.response.code).to.eql(200); });') },
        { name: 'Metrics', request: { method: 'GET', header: [], url: url('/metrics'),
          auth: { type: 'apikey', apikey: [{ key: 'key', value: 'X-Metrics-Key', type: 'string' }, { key: 'value', value: '{{metricsKey}}', type: 'string' }, { key: 'in', value: 'header', type: 'string' }] } },
          response: [{ name: 'ok', code: 200, status: 'OK', body: '{"synthetic":"example"}' }] },
        { name: 'Unchecked', request: { method: 'GET', header: [], url: url('/unchecked') } },
      ] },
    ],
  };
};

test('MIG-3-02: an imported collection, exported and imported again, gives an equivalent suite', t => {
  const { root } = project(t);
  const suitesIn = name => JSON.parse(readFileSync(join(root, LAYOUT.suites, `${name}.json`), 'utf8')).requests;
  // What "equivalent" means here: the same steps in the same order, each with
  // the same request and the same assertions. Provenance notes may differ.
  const comparable = steps => steps.map(({ id, method, path, params, headers, body, auth, expect }) => ({ id, method, path, params, headers, body, auth, expect }));

  writeFileSync(join(root, 'source.postman_collection.json'), JSON.stringify(sourceCollection()));
  const first = run(root, 'import', 'source.postman_collection.json', '--suite', 'first');
  assert.equal(first.status, 0, first.stderr);
  const exported = run(root, 'export', 'postman', '--suite', 'first', '--out', 'exported.postman_collection.json', '--json');
  assert.equal(exported.status, 0, exported.stderr);
  const second = run(root, 'import', 'exported.postman_collection.json', '--suite', 'second');
  assert.equal(second.status, 0, second.stderr);

  const before = suitesIn('first'), after = suitesIn('second');
  assert.deepEqual(comparable(after), comparable(before));

  // The comparison is only worth something if the first import carried the
  // material: every runnable request, its inputs, its auth and its assertions.
  assert.deepEqual(before.map(step => step.id), ['orders/get-order', 'orders/create-order', 'status/health', 'status/metrics']);
  assert.equal(before[0].path, '/orders/{orderId}');
  assert.deepEqual(before[0].params, { expand: '{expand}', region: 'north' });
  assert.equal(before[0].expect.length, 10);
  assert.deepEqual(before[1].body, { title: '{title}', quantity: 2, options: { gift: true, tags: ['a', 'b'] } });
  assert.deepEqual(before.map(step => step.auth), ['bearer:ACCESS_TOKEN', 'bearer:ACCESS_TOKEN', 'none', 'header:X-Metrics-Key:METRICS_KEY']);
  assert.deepEqual(before[3].expect, [{ status: 200 }]);
  // Nothing was dropped on the way out: every step and assertion was written,
  // and so was the one request that has no check, which comes back to the
  // todo file as it was.
  const { counts } = JSON.parse(exported.stdout).report;
  assert.deepEqual({ written: counts.written, left_out: counts.left_out, assertions_left_out: counts.assertions_left_out }, { written: 5, left_out: 0, assertions_left_out: 0 });
  assert.equal(counts.without_a_check, 1);
  assert.equal(counts.assertions_written, before.reduce((sum, step) => sum + step.expect.length, 0));
  const todoIn = name => JSON.parse(readFileSync(join(root, LAYOUT.suites, `${name}.todo.json`), 'utf8'));
  assert.deepEqual(comparable(todoIn('second')), comparable(todoIn('first')));
  assert.deepEqual(todoIn('first').map(entry => entry.id), ['status/unchecked']);
});

test('MIG-3-03: a configured credential, environment values, recorded evidence and hand-edited literals never reach the exported file', t => {
  const { root } = project(t);
  // Every private value is distinctive, so finding any of them anywhere in the
  // output is unambiguous. None is a real credential or a vendor key format.
  const secret = {
    token: 'credential-value-b81e44c2f09a', host: 'private-host-7f3a.example.test', tenant: 'tenant-value-41c7',
    orderId: 'order-value-93b1', region: 'region-value-5d2e', evidence: 'evidence-response-6aa0',
    header: 'header-literal-0c9d77aa41', query: 'query-literal-55e1b2', password: 'body-literal-e4417', shaped: 'inline-literal-77c3d1',
    // Planted in the import's names-only record, where only names belong.
    recordedName: ['sk', 'live', 'c41d8e07a2b94f5d8c36e1a7'].join('_'), recordedVariable: 'facts-variable-2b7e90', recordedNote: 'facts-note-83d1c5',
  };
  const stackFolder = join(root, LAYOUT.collection, 'orders');
  mkdirSync(stackFolder, { recursive: true });
  writeFileSync(join(stackFolder, 'stack.json'), JSON.stringify({ v: 1, name: 'orders', title: 'Orders API', default_environment: 'local',
    environments: { local: { baseUrl: `https://${secret.host}/v1`, auth: 'bearer:ORDERS_EXPORT_TOKEN', envFile: 'orders.env',
      headers: { 'X-Tenant': secret.tenant }, variables: { orderId: secret.orderId, region: secret.region } } } }));
  writeFileSync(join(stackFolder, 'orders.env'), `ORDERS_EXPORT_TOKEN=${secret.token}\n`);
  mkdirSync(join(root, LAYOUT.evidence, 'orders'), { recursive: true });
  writeFileSync(join(root, LAYOUT.evidence, 'orders', 'run-00000000-0000-4000-8000-000000000000.json'), JSON.stringify({
    request: { url: `https://${secret.host}/v1/orders/${secret.orderId}`, headers: { authorization: `Bearer ${secret.token}` } },
    response: { status: 200, body: { id: secret.orderId, note: secret.evidence } } }));

  const file = join(root, 'configured.suite-input.json');
  writeFileSync(file, JSON.stringify({ v: 2, stack: 'orders', requests: [
    { id: 'orders/get-order', method: 'GET', path: '/orders/{orderId}', params: { region: '{region}' }, expect: [{ status: 200 }, { json: 'id', exists: true }] }] }));
  assert.equal(run(root, 'suite', 'save', 'configured', file).status, 0);
  rmSync(file);
  // The record an import leaves beside a suite is one of export's inputs. This
  // one holds a credential-shaped string where the base URL variable's name
  // belongs, and other strings in fields export has no business reading.
  assert.ok(secretIn(secret.recordedName), 'the planted name has a credential\'s shape');
  writeFileSync(join(root, LAYOUT.suites, 'configured.environment-facts.json'), JSON.stringify({ v: 1, source_kind: 'postman-environment', suite: 'configured', stack: 'orders',
    base_url_variable: secret.recordedName, note: secret.recordedNote, globals: [],
    environments: [{ name: 'local', source_name: secret.recordedNote, variables: [{ name: secret.recordedVariable, type: 'default', enabled: true }] }] }));
  // A suite file is hand-editable, so the guard `suite save` applies cannot be
  // assumed. This one is written straight to disk with literals in it.
  writeFileSync(join(root, LAYOUT.suites, 'hand-edited.json'), JSON.stringify({ v: 2, name: 'hand-edited', stack: 'orders', on_failure: 'continue', requests: [
    { id: 'session/open', method: 'POST', path: '/sessions', params: { api_key: secret.query, page: 1 }, headers: { Authorization: `Bearer ${secret.header}`, Accept: 'application/json' },
      body: { user: 'reader', password: secret.password }, expect: [{ status: 201 }] },
    { id: 'session/annotate', method: 'POST', path: '/notes', body: { note: `token=${secret.shaped}` }, expect: [{ status: 200 }] }] }));

  const leaked = text => Object.entries(secret).filter(([, value]) => text.includes(value)).map(([name]) => name);
  const strings = value => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.entries(value).flatMap(([key, child]) => [key, ...strings(child)]) : [];
  const exportSuite = name => {
    const result = runWith({ ORDERS_EXPORT_TOKEN: secret.token }, root, 'export', 'postman', '--suite', name, '--out', `${name}.json`, '--json');
    assert.equal(result.status, 0, result.stderr);
    const text = readFileSync(join(root, `${name}.json`), 'utf8');
    assert.deepEqual(leaked(text), [], 'the exported file');
    assert.deepEqual(leaked(result.stdout + result.stderr), [], 'the printed report');
    assert.deepEqual(strings(JSON.parse(text)).filter(value => secretIn(value)), [], 'no credential-shaped string');
    return { collection: JSON.parse(text), report: JSON.parse(result.stdout).report };
  };

  // The credential is exported as the NAME of its variable, from the committed
  // stack file; the base URL and the environment's variables are variables.
  const configured = exportSuite('configured');
  assert.deepEqual(configured.collection.auth, { type: 'bearer', bearer: [{ key: 'token', value: '{{ORDERS_EXPORT_TOKEN}}', type: 'string' }] });
  assert.equal(requestsIn(configured.collection.item)[0].request.url.raw, '{{baseUrl}}/orders/{{orderId}}?region={{region}}');
  assert.deepEqual(configured.report.credential_variables, ['ORDERS_EXPORT_TOKEN']);
  assert.ok(configured.collection.variable.every(variable => variable.value === ''));
  // The planted name was refused and the refusal is in the report, unrepeated.
  assert.equal(configured.report.base_url_variable.name, 'baseUrl');
  assert.ok(configured.report.collection_losses.some(loss => loss.what === 'recorded base URL variable name'));

  // Hand-edited literals: credential-named fields are dropped or replaced by
  // name, and a step with a credential-shaped value is left out whole.
  const handEdited = exportSuite('hand-edited');
  const [open] = requestsIn(handEdited.collection.item);
  assert.deepEqual(requestsIn(handEdited.collection.item).map(item => item.name), ['open']);
  assert.deepEqual(open.request.header, [{ key: 'Accept', value: 'application/json' }]);
  assert.deepEqual(open.request.url.query, [{ key: 'page', value: '1' }]);
  assert.deepEqual(JSON.parse(open.request.body.raw), { user: 'reader', password: '{{password}}' });
  assert.deepEqual(handEdited.report.items.map(item => [item.id, item.status, item.losses.map(loss => loss.what)]), [
    ['session/open', 'partial', ["header 'Authorization'", "query parameter 'api_key'", "body field 'password'"]],
    ['session/annotate', 'left-out', ['request']]]);
});

test('MIG-3-04: a non-HTTP step and an assertion the importer cannot read back are reported with reasons, and the rest is written', t => {
  const { root } = project(t);
  saveSuite(root, 'mixed', [
    { id: 'items/list', method: 'GET', path: '/items', expect: [{ status: 200 }, { json: 'items', length: 3 }] },
    { id: 'items/search', protocol: 'graphql', path: '/graphql', graphql: { document: 'query { items { id } }' }, expect: [{ json: 'data.items', exists: true }] },
  ]);

  const result = run(root, 'export', 'postman', '--suite', 'mixed', '--out', 'mixed.json', '--json');
  assert.equal(result.status, 0, result.stderr);
  const { report } = JSON.parse(result.stdout);
  assert.deepEqual({ items: report.counts.items, written: report.counts.written, partial: report.counts.partial, left_out: report.counts.left_out,
    assertions_written: report.counts.assertions_written, assertions_left_out: report.counts.assertions_left_out },
  { items: 2, written: 1, partial: 1, left_out: 1, assertions_written: 1, assertions_left_out: 2 });
  const [list, search] = report.items;
  assert.deepEqual([list.id, list.status, list.losses.map(loss => loss.what)], ['items/list', 'partial', ['assertion 2']]);
  assert.deepEqual([search.id, search.status, search.losses.map(loss => loss.what)], ['items/search', 'left-out', ['request']]);
  for (const loss of [...list.losses, ...search.losses]) assert.ok(loss.reason.length > 0);

  const requests = requestsIn(JSON.parse(readFileSync(join(root, 'mixed.json'), 'utf8')).item);
  assert.deepEqual(requests.map(item => item.name), ['list']);
  const script = requests[0].event[0].script.exec.join('\n');
  assert.ok(script.includes('pm.response.to.have.status(200)'));
  assert.ok(!/length/i.test(script), 'an assertion with no readable form is reported, never approximated');

  // The plain report ends by stating how many items were written and left out.
  const plain = run(root, 'export', 'postman', '--suite', 'mixed', '--dry-run');
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout.trimEnd().split('\n').at(-1), /1 of 2 items written, 1 left out/);

  // With nothing left to write there is no file and the command fails by name.
  saveSuite(root, 'protocol-only', [{ id: 'search', protocol: 'graphql', path: '/graphql', graphql: { document: 'query { items { id } }' }, expect: [{ json: 'data', exists: true }] }]);
  const empty = run(root, 'export', 'postman', '--suite', 'protocol-only', '--out', 'empty.json');
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /EXPORT_EMPTY/);
  assert.equal(existsSync(join(root, 'empty.json')), false);
});

test('MIG-3-05: the saved requests of one stack export as items with variables for their typed inputs', t => {
  const { root } = project(t);
  const stack = (name, document, contract) => {
    const folder = join(root, LAYOUT.collection, name);
    mkdirSync(folder, { recursive: true });
    if (contract) writeFileSync(join(folder, 'openapi.json'), JSON.stringify(contract));
    writeFileSync(join(folder, 'stack.json'), JSON.stringify({ v: 1, name, default_environment: 'local', ...(contract ? { contract: 'openapi.json' } : {}), environments: { local: document } }));
  };
  stack('orders', { baseUrl: 'https://orders.example.test', auth: 'bearer:ORDERS_TOKEN' }, { openapi: '3.0.3', info: { title: 'Orders', version: '1' }, paths: {
    '/orders/{id}': { get: { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'detail', in: 'query', schema: { type: 'string', enum: ['compact', 'full'] } }, { name: 'limit', in: 'query', schema: { type: 'integer' } },
      { name: 'x-request-note', in: 'header', schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } } },
    '/orders': { post: { requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['title'], properties: {
      title: { type: 'string' }, quantity: { type: 'integer' }, gift: { type: 'boolean' }, tags: { type: 'array', items: { type: 'string' } } } } } } }, responses: { 201: { description: 'created' } } } },
    '/sessions': { post: { requestBody: { required: true, content: { 'application/x-www-form-urlencoded': { schema: { type: 'object', required: ['device'], properties: { device: { type: 'string' } } } } } }, responses: { 200: { description: 'ok' } } } },
  } });
  stack('billing', { baseUrl: 'https://billing.example.test' });
  const create = document => {
    writeFileSync(join(root, 'saved-input.json'), JSON.stringify(document));
    const result = run(root, 'saved', 'create', '--file', 'saved-input.json');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    rmSync(join(root, 'saved-input.json'));
  };
  create({ folder: 'orders', name: 'lookup', stack: 'orders', environment: 'local', credentials: ['bearer:ORDERS_TOKEN'],
    request: { method: 'GET', path: '/orders/{id}', bindings: { path: { id: { $input: 'order_id' } },
      query: { detail: { $enum: 'compact' }, limit: { $input: 'page_size' } }, headers: { 'x-request-note': { $input: 'private_note' } } } },
    inputs: { order_id: { type: 'string' }, page_size: { type: 'integer' }, private_note: { type: 'string', sensitive: true, source: { env: 'ORDER_NOTE' } } } });
  create({ folder: 'orders', name: 'create', stack: 'orders', environment: 'local', credentials: ['bearer:ORDERS_TOKEN'],
    request: { method: 'POST', path: '/orders', body_type: 'json', bindings: { body: { title: { $input: 'title' }, quantity: { $input: 'quantity' }, gift: { $input: 'gift' }, tags: { $input: 'tags' } } } },
    inputs: { title: { type: 'string' }, quantity: { type: 'integer' }, gift: { type: 'boolean' }, tags: { type: 'array' } } });
  create({ folder: 'sessions', name: 'open', stack: 'orders', environment: 'local', credentials: ['bearer:ORDERS_TOKEN'],
    request: { method: 'POST', path: '/sessions', body_type: 'form', bindings: { body: { device: { $input: 'device_id' } } } }, inputs: { device_id: { type: 'string' } } });
  create({ folder: 'invoices', name: 'show', stack: 'billing', environment: 'local',
    request: { method: 'GET', path: '/invoices/{id}', bindings: { path: { id: { $input: 'invoice_id' } } } }, inputs: { invoice_id: { type: 'string' } } });

  const result = runWith({ ORDER_NOTE: 'note-value-2c61' }, root, 'export', 'postman', '--saved', 'orders', '--out', 'orders-saved.json', '--json');
  assert.equal(result.status, 0, result.stderr);
  const { report } = JSON.parse(result.stdout);
  assert.deepEqual(report.source, { kind: 'saved-requests', stack: 'orders' });
  assert.deepEqual(report.items.map(item => [item.id, item.status]), [['orders/create', 'written'], ['orders/lookup', 'written'], ['sessions/open', 'written']]);
  const text = readFileSync(join(root, 'orders-saved.json'), 'utf8'), collection = JSON.parse(text);
  assertCollectionStructure(collection);
  assert.ok(!text.includes('note-value-2c61') && !text.includes('orders.example.test'), 'no input value and no base URL');
  assert.deepEqual(collection.item.map(folder => [folder.name, folder.item.map(item => item.name)]), [['orders', ['create', 'lookup']], ['sessions', ['open']]]);
  const [created, lookup, open] = requestsIn(collection.item);

  // Path, query and header inputs are variables; a contract enum is the literal.
  assert.equal(lookup.request.url.raw, '{{baseUrl}}/orders/{{order_id}}?detail=compact&limit={{page_size}}');
  assert.deepEqual(lookup.request.header, [{ key: 'x-request-note', value: '{{private_note}}' }]);
  // In a JSON body a string input is quoted and every other type is bare, so
  // the body is valid JSON once values are substituted.
  const filled = created.request.body.raw.replace('{{title}}', 'A title').replace('{{quantity}}', '2').replace('{{gift}}', 'true').replace('{{tags}}', '["a"]');
  assert.deepEqual(JSON.parse(filled), { title: 'A title', quantity: 2, gift: true, tags: ['a'] });
  assert.deepEqual(open.request.body, { mode: 'urlencoded', urlencoded: [{ key: 'device', value: '{{device_id}}' }] });

  // Each input is a declared variable with its type and no value.
  const variables = Object.fromEntries(collection.variable.map(variable => [variable.key, variable]));
  assert.deepEqual(Object.keys(variables).sort(), ['baseUrl', 'device_id', 'gift', 'order_id', 'page_size', 'private_note', 'quantity', 'tags', 'title']);
  assert.ok(collection.variable.every(variable => variable.value === ''));
  assert.deepEqual(['order_id', 'page_size', 'quantity', 'gift', 'tags'].map(key => variables[key].type), ['string', 'number', 'number', 'boolean', 'any']);
  // The stack's credential reference is one collection auth block; a saved
  // request has no assertions, so no test script is invented for it.
  assert.deepEqual(collection.auth, { type: 'bearer', bearer: [{ key: 'token', value: '{{ORDERS_TOKEN}}', type: 'string' }] });
  assert.ok(requestsIn(collection.item).every(item => item.event === undefined && item.request.auth === undefined));
});

test('MIG-3-06: an existing file, a destination outside the project and one inside the managed directory are refused by name', t => {
  const { parent, root } = project(t);
  saveSuite(root, 'smoke', [{ id: 'health', method: 'GET', path: '/health', expect: [{ status: 200 }] }]);
  const exportTo = (...args) => run(root, 'export', 'postman', '--suite', 'smoke', ...args);

  writeFileSync(join(root, 'kept.json'), 'kept bytes\n');
  const existing = exportTo('--out', 'kept.json');
  assert.equal(existing.status, 1);
  assert.equal(errorCode(existing), 'EXPORT_FILE_EXISTS');
  assert.equal(readFileSync(join(root, 'kept.json'), 'utf8'), 'kept bytes\n');
  const replaced = exportTo('--out', 'kept.json', '--overwrite');
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.equal(JSON.parse(readFileSync(join(root, 'kept.json'), 'utf8')).info.schema, SCHEMA);

  const outside = exportTo('--out', join('..', 'outside.json'));
  assert.equal(outside.status, 1);
  assert.equal(errorCode(outside), 'OUTPUT_OUTSIDE_PROJECT');
  assert.ok(JSON.parse(outside.stderr).error.message.includes('outside.json'));
  assert.equal(existsSync(join(parent, 'outside.json')), false);
  const allowed = exportTo('--out', join('..', 'outside.json'), '--allow-outside-project');
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(existsSync(join(parent, 'outside.json')), true);

  const managed = exportTo('--out', join(LAYOUT.suites, 'export.json'));
  assert.equal(managed.status, 1);
  assert.equal(errorCode(managed), 'EXPORT_DESTINATION_RESERVED');
  assert.equal(existsSync(join(root, LAYOUT.suites, 'export.json')), false);

  const dryRun = exportTo('--out', 'never.json', '--dry-run');
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.equal(existsSync(join(root, 'never.json')), false);
});

test('MIG-3-06: a destination through a symbolic link is refused by name, with or without --overwrite',
  { skip: process.platform === 'win32' && 'creating symbolic links needs a privilege the Windows test account may not hold' }, t => {
    const { parent, root } = project(t);
    saveSuite(root, 'smoke', [{ id: 'health', method: 'GET', path: '/health', expect: [{ status: 200 }] }]);
    mkdirSync(join(parent, 'elsewhere'));
    writeFileSync(join(parent, 'elsewhere', 'target.json'), 'target bytes\n');
    symlinkSync(join(parent, 'elsewhere'), join(root, 'linked-directory'));
    symlinkSync(join(parent, 'elsewhere', 'target.json'), join(root, 'linked-file.json'));

    for (const args of [['--out', join('linked-directory', 'new.json')], ['--out', 'linked-file.json'], ['--out', 'linked-file.json', '--overwrite']]) {
      const refused = run(root, 'export', 'postman', '--suite', 'smoke', ...args);
      assert.equal(refused.status, 1, args.join(' '));
      assert.equal(errorCode(refused), 'OUTPUT_UNSAFE_PATH', args.join(' '));
    }
    assert.equal(existsSync(join(parent, 'elsewhere', 'new.json')), false);
    assert.equal(readFileSync(join(parent, 'elsewhere', 'target.json'), 'utf8'), 'target bytes\n');
  });

// --- with environment files -----------------------------------------------------
//
// A team's Postman material: one collection and one environment export per
// deployment. Everything is synthetic and built here; the exports live outside
// the project, as a download would.

const execFileAsync = promisify(execFile);
const teamEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('API_') && !/^ORDERS_/.test(key))),
  NO_COLOR: '1', API_USAGE_LOG: '/dev/null', API_CONTEXT_OFF: '1' });
const cli = (root, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', timeout: 30000, env: teamEnv() });
// A run talks to a server in this process, so the command must not block it.
async function cliAsync(root, ...args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', timeout: 30000, env: teamEnv() });
    return { status: 0, stdout, stderr };
  } catch (error) { return { status: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }; }
}
function gitProject(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'export-postman-team-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
}
// The Orders API on the loopback address, recording what it is sent. Staging is
// the same server under a path prefix, so both environments have a base URL.
async function ordersApi(t) {
  const seen = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const url = decodeURIComponent(request.url), path = url.replace(/^\/staging/, '').split('?')[0];
      seen.push({ method: request.method, url, authorization: request.headers.authorization ?? null, key: request.headers['x-orders-key'] ?? null,
        region: request.headers['x-region'] ?? null, body: body || null });
      const send = (status, value) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (request.method === 'POST' && path === '/orders') return send(201, { id: 'ord-123' });
      if (path.startsWith('/orders/')) return send(200, { id: 'ord-123', status: 'open' });
      if (path === '/admin/keys') return send(200, { keys: [] });
      return send(200, { ok: true });
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => server.close(done)));
  return { seen, origin: `http://127.0.0.1:${server.address().port}` };
}
// One collection-level bearer credential, a chained request, placeholders in a
// path, a query, a header and a body. With `ownCredential`, one request brings
// its own API key and one says it takes no credential at all.
function teamExports(t, { base = 'baseUrl', ownCredential = false, origin = 'http://127.0.0.1:4010' } = {}) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'export-postman-downloads-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const tests = (...lines) => [{ listen: 'test', script: { type: 'text/javascript', exec: lines } }];
  const url = raw => ({ raw: `{{${base}}}${raw}` });
  const collection = { info: { name: 'Orders', schema: SCHEMA },
    auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{ORDERS_TOKEN}}', type: 'string' }] },
    item: [
      { name: 'Health', request: { method: 'GET', header: [], url: url('/health'), ...(ownCredential ? { auth: { type: 'noauth' } } : {}) },
        event: tests('pm.test("ok", function () { pm.response.to.have.status(200); });') },
      { name: 'Create Order', request: { method: 'POST', header: [{ key: 'Content-Type', value: 'application/json' }], url: url('/orders'),
        body: { mode: 'raw', raw: JSON.stringify({ sku: 'abc', tenant: '{{tenantId}}' }), options: { raw: { language: 'json' } } } },
        event: tests('pm.test("created", function () { pm.response.to.have.status(201); });', 'pm.collectionVariables.set("orderId", pm.response.json().id);') },
      { name: 'Get Order', request: { method: 'GET', header: [{ key: 'X-Region', value: '{{region}}' }], url: url('/orders/{{orderId}}?tenant={{tenantId}}') },
        event: tests('pm.test("got", function () {', '  pm.response.to.have.status(200);', '  pm.expect(pm.response.json().status).to.eql("open");', '});') },
      { name: 'Admin', item: [
        { name: 'List Keys', request: { method: 'GET', header: [], url: url('/admin/keys'),
          ...(ownCredential ? { auth: { type: 'apikey', apikey: [{ key: 'key', value: 'X-Orders-Key', type: 'string' }, { key: 'value', value: '{{ORDERS_KEY}}', type: 'string' }, { key: 'in', value: 'header', type: 'string' }] } } : {}) },
          event: tests('pm.test("keys", function () {', '  pm.response.to.have.status(200);', '  pm.expect(pm.response.json().keys).to.be.an("array");', '});') }] },
    ] };
  const variable = (key, value, type = 'default') => ({ key, value, type, enabled: true });
  const environment = (name, baseUrl) => ({ name, _postman_variable_scope: 'environment',
    values: [variable(base, baseUrl), variable('ORDERS_TOKEN', 'x', 'secret'), variable('ORDERS_KEY', 'x', 'secret'), variable('tenantId', 'x'), variable('region', 'x')] });
  const write = (name, value) => { const file = join(folder, name); writeFileSync(file, JSON.stringify(value, null, 2)); return file; };
  return { collection: write('orders.postman_collection.json', collection),
    flags: ['--environment-file', write('dev.postman_environment.json', environment('Dev', origin)),
      '--environment-file', write('staging.postman_environment.json', environment('Staging', `${origin}/staging`))] };
}
const stackFile = root => join(root, LAYOUT.collection, 'orders', 'stack.json');
const environmentsOf = root => JSON.parse(readFileSync(stackFile(root), 'utf8')).environments;
const stepsOf = (root, name = 'orders') => JSON.parse(readFileSync(join(root, LAYOUT.suites, `${name}.json`), 'utf8')).requests
  .map(({ id, method, path, params, headers, body, auth, expect, capture }) => ({ id, method, path, params, headers, body, auth, expect, capture }));

// Import with two environment files, run, export, import the exported file
// into a fresh project, run again, then import it over the first project.
// Returns what each scenario asserts on.
async function roundTripWithEnvironments(t, { ownCredential }) {
  const api = await ordersApi(t), team = teamExports(t, { ownCredential, origin: api.origin });
  const values = { token: 'token-value-5c1e77a9', key: 'key-value-90b3d2f4', tenant: 'tenant-value-3e8a', region: 'region-value-71cd' };
  const fill = root => { for (const name of ['dev', 'staging']) writeFileSync(join(root, LAYOUT.collection, 'orders', 'local', `${name}.env`),
    `ORDERS_TOKEN=${values.token}\nORDERS_KEY=${values.key}\ntenantId=${values.tenant}-${name}\nregion=${values.region}-${name}\n`, { mode: 0o600 }); };
  const sent = async (root, environment) => { const from = api.seen.length; await cliAsync(root, 'suite', 'run', 'orders', '--env', environment, '--json'); return api.seen.slice(from); };
  const output = [];
  const must = result => { assert.equal(result.status, 0, result.stderr); output.push(result.stdout, result.stderr); return result; };

  const one = gitProject(t), two = gitProject(t);
  must(cli(one, 'import', team.collection, ...team.flags));
  fill(one);
  const first = { environments: environmentsOf(one), steps: stepsOf(one), dev: await sent(one, 'dev'), staging: await sent(one, 'staging') };
  const exportedPath = join(one, 'orders.exported.json');
  const { report } = JSON.parse(must(cli(one, 'export', 'postman', '--suite', 'orders', '--out', exportedPath, '--json')).stdout);
  const exportedText = readFileSync(exportedPath, 'utf8'), collection = JSON.parse(exportedText);

  must(cli(two, 'import', exportedPath, ...team.flags, '--suite', 'orders'));
  fill(two);
  const second = { environments: environmentsOf(two), steps: stepsOf(two), dev: await sent(two, 'dev'), staging: await sent(two, 'staging') };

  const before = { stack: readFileSync(stackFile(one), 'utf8'), local: readFileSync(join(one, LAYOUT.collection, 'orders', 'local', 'dev.env'), 'utf8') };
  must(cli(one, 'import', exportedPath, ...team.flags, '--suite', 'orders'));
  const over = { stackUnchanged: readFileSync(stackFile(one), 'utf8') === before.stack, steps: stepsOf(one),
    localUnchanged: readFileSync(join(one, LAYOUT.collection, 'orders', 'local', 'dev.env'), 'utf8') === before.local };

  // No filled-in value and no base URL is in the exported file or in anything a command printed.
  for (const value of [...Object.values(values), api.origin]) {
    assert.ok(!exportedText.includes(value), 'the exported file holds no value');
    if (value !== api.origin) assert.ok(!output.join('\n').includes(value), 'no command printed a value');
  }
  return { one, first, second, over, report, collection };
}

test('MIG-3-09 and MIG-3-13: one credential with environment files comes back with the same steps and environments, sends the same requests, and reports no loss for a capture it wrote', async t => {
  const { first, second, over, report, collection } = await roundTripWithEnvironments(t, { ownCredential: false });

  // The first import carried the material this comparison is about.
  assert.deepEqual(first.steps.map(step => [step.id, step.auth]), [['health', 'bearer:ORDERS_TOKEN'], ['create-order', 'bearer:ORDERS_TOKEN'], ['get-order', 'bearer:ORDERS_TOKEN'], ['admin/list-keys', 'bearer:ORDERS_TOKEN']]);
  assert.deepEqual(first.steps[1].capture, { orderId: 'id' });
  assert.deepEqual(Object.entries(first.environments).map(([name, environment]) => [name, environment.auth, environment.localVariables]),
    [['dev', 'bearer:ORDERS_TOKEN', ['region', 'tenantId']], ['staging', 'bearer:ORDERS_TOKEN', ['region', 'tenantId']]]);
  assert.equal(first.dev.length, 4, 'the first suite sent every request');
  assert.ok(first.dev.every(request => request.authorization === 'Bearer token-value-5c1e77a9'));
  assert.equal(first.dev[2].url, '/orders/ord-123?tenant=tenant-value-3e8a-dev', 'the chained value and the environment\'s variable were sent');

  assert.deepEqual(second.steps, first.steps);
  assert.deepEqual(second.environments, first.environments);
  assert.deepEqual(second.dev, first.dev);
  assert.deepEqual(second.staging, first.staging);
  assert.ok(over.stackUnchanged && over.localUnchanged, 'imported over the first project, the environments and the filled-in private file are untouched');
  assert.deepEqual(over.steps, first.steps);

  // MIG-3-13: the chained step's capture is in the file, so nothing is lost.
  assert.ok(requestsIn(collection.item)[1].event[0].script.exec.includes('pm.collectionVariables.set("orderId", pm.response.json().id);'));
  assert.deepEqual(report.items.map(item => [item.id, item.status, item.losses]), [['health', 'written', []], ['create-order', 'written', []], ['get-order', 'written', []], ['admin/list-keys', 'written', []]]);
  assert.equal(report.counts.captures_written, 1);
});

test('MIG-3-10: with a second credential and a request that takes none, the environments keep their reference, in a fresh project and over the original', async t => {
  const { one, first, second, over, report, collection } = await roundTripWithEnvironments(t, { ownCredential: true });
  const bearer = { type: 'bearer', bearer: [{ key: 'token', value: '{{ORDERS_TOKEN}}', type: 'string' }] };

  assert.deepEqual(first.steps.map(step => [step.id, step.auth]), [['health', 'none'], ['create-order', 'bearer:ORDERS_TOKEN'], ['get-order', 'bearer:ORDERS_TOKEN'], ['admin/list-keys', 'header:X-Orders-Key:ORDERS_KEY']]);
  assert.deepEqual(Object.values(first.environments).map(environment => environment.auth), ['bearer:ORDERS_TOKEN', 'bearer:ORDERS_TOKEN']);

  // The environment's reference is the collection's block; a block sits on a
  // request only where that request differs.
  assert.deepEqual(collection.auth, bearer);
  assert.deepEqual(requestsIn(collection.item).map(item => [item.name, item.request.auth ?? null]), [
    ['health', { type: 'noauth' }], ['create-order', null], ['get-order', null],
    ['list-keys', { type: 'apikey', apikey: [{ key: 'key', value: 'X-Orders-Key', type: 'string' }, { key: 'value', value: '{{ORDERS_KEY}}', type: 'string' }, { key: 'in', value: 'header', type: 'string' }] }]]);
  assert.deepEqual(report.collection_auth, { reference: 'bearer:ORDERS_TOKEN', basis: 'stack-environment', requests_with_own_block: 2 });

  assert.deepEqual(second.environments, first.environments);
  assert.deepEqual(second.steps, first.steps);
  assert.ok(first.dev.length > 0, 'the first suite sent the requests its environment holds a reference for');
  assert.deepEqual(second.dev, first.dev);
  assert.deepEqual(second.staging, first.staging);
  assert.ok(over.stackUnchanged && over.localUnchanged, 'imported over the first project, the environments still hold their reference');
  assert.deepEqual(over.steps, first.steps);

  // The collection's block is the environment's reference even when no request
  // of the suite runs under it. A request whose own reference cannot be read
  // must not be sent with that credential: it is written with no
  // authentication, and the report names it.
  const apiKey = requestsIn(collection.item)[3].request.auth;
  writeFileSync(join(one, 'elsewhere.suite-input.json'), JSON.stringify({ v: 2, stack: 'orders', requests: [
    { id: 'keys', method: 'GET', path: '/admin/keys', auth: 'header:X-Orders-Key:ORDERS_KEY', expect: [{ status: 200 }] },
    { id: 'elsewhere', method: 'GET', path: 'https://status.example.test/ping', expect: [{ status: 200 }] }] }));
  assert.equal(cli(one, 'suite', 'save', 'elsewhere', 'elsewhere.suite-input.json').status, 0);
  const elsewhere = cli(one, 'export', 'postman', '--suite', 'elsewhere', '--out', 'elsewhere.json', '--json');
  assert.equal(elsewhere.status, 0, elsewhere.stderr);
  const written = JSON.parse(readFileSync(join(one, 'elsewhere.json'), 'utf8'));
  assert.deepEqual(written.auth, bearer);
  assert.deepEqual(requestsIn(written.item).map(item => item.request.auth), [apiKey, { type: 'noauth' }]);
  assert.deepEqual(JSON.parse(elsewhere.stdout).report.items.map(item => [item.id, item.status, item.losses.map(loss => loss.what)]), [['keys', 'written', []], ['elsewhere', 'partial', ['authentication']]]);
});

test('MIG-3-11: the base URL variable keeps the name the import recorded, and falls back to baseUrl, with the reason, when none is recorded or the recorded one is refused', t => {
  const team = teamExports(t, { base: 'apiRoot' }), one = gitProject(t), two = gitProject(t);
  assert.equal(cli(one, 'import', team.collection, ...team.flags).status, 0);
  const exportOrders = () => {
    const result = cli(one, 'export', 'postman', '--suite', 'orders', '--out', 'orders.exported.json', '--overwrite', '--json');
    assert.equal(result.status, 0, result.stderr);
    return { report: JSON.parse(result.stdout).report, collection: JSON.parse(readFileSync(join(one, 'orders.exported.json'), 'utf8')) };
  };
  const hosts = collection => [...new Set(requestsIn(collection.item).map(item => item.request.url.raw.split('/')[0]))];

  const recorded = exportOrders();
  assert.deepEqual(hosts(recorded.collection), ['{{apiRoot}}']);
  assert.ok(recorded.collection.variable.some(variable => variable.key === 'apiRoot' && variable.value === ''));
  assert.ok(!recorded.collection.variable.some(variable => variable.key === 'baseUrl'));
  // The name is the recorded one. The host came from the environment files, so
  // the variable is written with no value (test/export-postman-base-url.test.mjs).
  const { value: baseValue, ...baseName } = recorded.report.base_url_variable;
  assert.deepEqual(baseName, { name: 'apiRoot', basis: 'recorded' });
  assert.equal(baseValue.written, false);
  // A second import into a fresh project finds its host and creates the same environments.
  assert.equal(cli(two, 'import', join(one, 'orders.exported.json'), ...team.flags, '--suite', 'orders').status, 0);
  assert.deepEqual(environmentsOf(two), environmentsOf(one));
  assert.deepEqual(stepsOf(two), stepsOf(one));

  // A recorded name that is refused: the file uses baseUrl and the report says why.
  const factsPath = join(one, LAYOUT.suites, 'orders.environment-facts.json'), facts = readFileSync(factsPath, 'utf8');
  assert.equal(JSON.parse(facts).base_url_variable, 'apiRoot');
  const withName = name => JSON.stringify({ ...JSON.parse(facts), base_url_variable: name });
  for (const [why, text] of [['it reads like a credential', withName('apiToken')], ['a placeholder of the suite has the name', withName('tenantId')],
    ['a credential variable of the suite has the name', withName('ORDERS_TOKEN')], ['it is not a variable name', withName('api root')], ['the record is not JSON', '{']]) {
    writeFileSync(factsPath, text);
    const refused = exportOrders();
    assert.deepEqual(hosts(refused.collection), ['{{baseUrl}}'], why);
    assert.equal(refused.report.base_url_variable.basis, 'default', why);
    const said = refused.report.collection_losses.filter(loss => loss.what === 'recorded base URL variable name');
    assert.equal(said.length, 1, why);
    assert.ok(said[0].reason.length > 0, why);
  }

  // No recorded name: baseUrl, with the reason, and nothing reported as refused.
  rmSync(factsPath);
  const unrecorded = exportOrders();
  assert.deepEqual(hosts(unrecorded.collection), ['{{baseUrl}}']);
  assert.equal(unrecorded.report.base_url_variable.basis, 'default');
  assert.ok(unrecorded.report.base_url_variable.reason.length > 0);
  assert.deepEqual(unrecorded.report.collection_losses.filter(loss => loss.what === 'recorded base URL variable name'), []);
});

test('MIG-3-11: a record reached through a symbolic link is not read, and the report says so',
  { skip: process.platform === 'win32' && 'creating symbolic links needs a privilege the Windows test account may not hold' }, t => {
    const team = teamExports(t, { base: 'apiRoot' }), root = gitProject(t);
    assert.equal(cli(root, 'import', team.collection, ...team.flags).status, 0);
    // The record is moved out of the project and a link is left in its place.
    const factsPath = join(root, LAYOUT.suites, 'orders.environment-facts.json');
    const outside = join(realpathSync(mkdtempSync(join(tmpdir(), 'export-postman-outside-'))), 'facts.json');
    t.after(() => rmSync(dirname(outside), { recursive: true, force: true }));
    writeFileSync(outside, readFileSync(factsPath, 'utf8'));
    rmSync(factsPath);
    symlinkSync(outside, factsPath);

    const result = cli(root, 'export', 'postman', '--suite', 'orders', '--dry-run', '--json');
    assert.equal(result.status, 0, result.stderr);
    const { report } = JSON.parse(result.stdout);
    assert.equal(report.base_url_variable.name, 'baseUrl');
    assert.ok(report.variables.includes('baseUrl') && !report.variables.includes('apiRoot'));
    assert.equal(report.collection_losses.filter(loss => loss.what === 'recorded base URL variable name').length, 1);
  });
