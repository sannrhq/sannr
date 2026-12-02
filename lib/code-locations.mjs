// Local source locations are navigation hints, never response evidence. The
// invocation owns one lazy source snapshot; nothing is written or requested.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { CONTEXT_BASENAME } from './brand.mjs';
import { extractRoutes, findSurfaces, upstreamCalls, upstreamUrls } from './audit.mjs';
import { mapSourceFiles, operationsFrom, parseYaml, readContextState, sourceFileFor } from './context.mjs';
import { resolveConfig } from './config.mjs';
import { contractMount } from './http-operation-context.mjs';
import { emailShaped } from './promote.mjs';
import { secretIn } from './verdicts.mjs';
import { stackCatalog } from './stacks.mjs';
import { withStackScope } from './stack-scope.mjs';
import { createSourceScan, currentSourceScan, withSourceScan } from './source-scan.mjs';

const invocations = new AsyncLocalStorage();
const indexes = new WeakMap();
const locationIdentities = new WeakMap(), locationFiles = new WeakMap(), locationLists = new WeakMap();
const METHODS = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (\/[^\s?#]*)$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const flagged = value => CONTROL.test(value) || Boolean(secretIn(value, { allowAuthReferences: true })) || emailShaped(value);
const safeText = value => flagged(String(value)) ? 'withheld' : String(value);
const portable = value => value.split(sep).join('/');
const inside = (root, file) => {
  const path = relative(root, file);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
};
const canonical = path => String(path).split(/[?#]/u)[0].replace(/\$\{[^}]*\}/gu, '{}')
  .split('/').map(segment => segment.startsWith(':') || /^\{[^{}]*\}$/u.test(segment) ? '{}' : segment)
  .join('/').replace(/\/+$/u, '') || '/';
const keyOf = (method, path) => `${method} ${canonical(path)}`;
const compose = (base, path) => `${base.replace(/\/+$/u, '')}/${path.replace(/^\/+/, '')}`;
const hostPort = value => {
  try { const url = new URL(value); return `${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`; }
  catch { return null; }
};
const unique = (values, identity) => [...new Map(values.map(value => [identity(value), value])).values()];
const locationKey = value => `${value.file}\u0000${value.line ?? ''}\u0000${value.kind}\u0000${value.code_path ?? ''}\u0000${value.state}`;
const addLocation = (list, location) => {
  let index = locationLists.get(list);
  if (!index) { index = new Map(); locationLists.set(list, index); }
  const key = locationIdentities.get(location) ?? locationKey(location), old = index.get(key);
  if (old) old.environments = [...new Set([...old.environments, ...location.environments])].sort();
  else { list.push(location); index.set(key, location); }
};
const emptyCode = () => ({ label: 'declared by code', defined_in: [], called_from: [] });
const safeAssign = (object, key, value) => Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true });

/** Shared by source locations and older fields that still expose a source path. */
export function codePathWithheld(root, file) {
  if (typeof file !== 'string' || !file) return true;
  root = resolve(root);
  const absolute = resolve(root, file), path = portable(relative(root, absolute));
  return !inside(root, absolute) || !path || flagged(path);
}

/** Preserve the callback's sync/async contract and reuse a containing scan. */
export function withCodeLocations(root, fn, options = {}) {
  root = resolve(root);
  const active = invocations.getStore();
  if (active?.root === root) return fn();
  const scan = currentSourceScan(root) ?? createSourceScan(root, options);
  return invocations.run({ root, scan, options, model: null, contexts: new Map() }, () => withSourceScan(scan, fn));
}

/** A map and its join use the same store read, including missing/damaged state. */
export function readCodeContext(root, stack, read) {
  const active = invocations.getStore(), key = stack ?? '';
  if (active?.root !== resolve(root)) return read();
  if (!active.contexts.has(key)) active.contexts.set(key, read());
  return active.contexts.get(key);
}

function contractIdentity(raw) {
  try {
    if (typeof raw === 'string') {
      const doc = /^\s*[\[{]/u.test(raw) ? JSON.parse(raw) : parseYaml(raw);
      // The join needs only identities, not the document's descriptions or
      // values. Keep its reusable parsed result small and source-only.
      if (doc && typeof doc === 'object') return { operations: operationsFrom(doc),
        digest: createHash('sha256').update(raw).digest('hex') };
    }
  } catch { /* A damaged contract contributes no guessed identities. */ }
  return null;
}
function readDocument(scan, file, cache) {
  if (!file) return null;
  file = resolve(file);
  if (cache.has(file)) return cache.get(file);
  const result = scan.memo(`code-contract:${file}`, () => {
    try { return contractIdentity(scan.read(file, { maxBytes: 16 * 1024 * 1024 })); }
    catch { return null; }
  }, { files: [file] });
  cache.set(file, result);
  return result;
}

/** A stack's contract and environments, resolved as the binding rule reads
 *  them: each environment's own contract, else the stack's. */
export function stackBinding(folder, document) {
  const contractOf = value => value ? resolve(folder, value) : null;
  return { contract: contractOf(document.contract),
    environments: Object.entries(document.environments ?? {}).map(([name, env]) => ({ name, ...env,
      contract: contractOf(env.contract ?? document.contract) })) };
}
// The single store's binding, from its structural configuration.
function legacyBinding(root, config, ctx) {
  const contract = config.contract ? resolve(root, config.contract) : ctx?.api?.contract ? resolve(root, ctx.api.contract) : null;
  return { contract,
    environments: config.baseUrl && config.baseUrlSource !== 'fallback'
      ? [{ name: config.name ?? 'default', baseUrl: config.baseUrl, contractPathPrefix: config.contractPathPrefix, contract }] : [] };
}

// Every API surface the scan discovers, indexed by contract path and exact
// contract bytes, with the nearest-service rule for files.
function serviceIndex(root, scan, documents, { routes = true } = {}) {
  const surfaces = findSurfaces(root, { includeFixtures: scan.includeFixtures }), services = [], byContract = new Map(), byDigest = new Map();
  for (const surface of surfaces) {
    const contract = readDocument(scan, surface.contract, documents);
    const service = { ...surface, contractData: contract, ...(routes ? { routes: extractRoutes(surface.dir) } : {}) };
    services.push(service);
    if (surface.contract) (byContract.get(resolve(surface.contract)) ?? byContract.set(resolve(surface.contract), []).get(resolve(surface.contract))).push(service);
    if (contract) (byDigest.get(contract.digest) ?? byDigest.set(contract.digest, []).get(contract.digest)).push(service);
  }
  const directories = new Set(services.map(service => resolve(service.dir))), nearest = new Map();
  const nearestService = file => {
    const directory = dirname(file);
    if (nearest.has(directory)) return nearest.get(directory);
    let found;
    for (let at = directory; inside(root, at); at = dirname(at)) {
      if (directories.has(at)) { found = at; break; }
      if (at === root) break;
    }
    nearest.set(directory, found); return found;
  };
  return { services, byContract, byDigest, nearestService };
}

// The binding rule. A contract binds when its path, else its exact bytes, name
// exactly one discovered service directory. A copied contract binds only by
// its exact bytes; matching a convenient path in an unrelated service is
// forbidden. A default contract overridden in every environment is not the
// active binding for any of those environments: it keeps its operations, not
// a claim that its source belongs to requests under a different contract.
// Returns the bound services and, per route key, the operations it may define
// with the environments that permit each one.
function contractBinding(index, row, file, data) {
  const candidates = index.byContract.get(file) ?? index.byDigest.get(data.digest) ?? [];
  if (new Set(candidates.map(service => resolve(service.dir))).size !== 1) return null;
  const environments = row.environments.filter(env => env.contract === file);
  if (row.environments.length && !environments.length) return null;
  const routes = new Map();
  for (const env of environments.length ? environments : [null]) {
    const prefix = env?.contractPathPrefix?.replace(/\/+$/u, '') ?? '';
    const mounted = data.operations.map(op => ({ ...op, endpointPath: `${prefix}${op.path}` }));
    const mount = env ? contractMount({ routes: mounted, ...(prefix ? { pathPrefix: prefix } : {}) }, env.baseUrl) : '';
    for (const op of mounted) for (const key of new Set([keyOf(op.method, op.path), keyOf(op.method, `${mount}${op.endpointPath}`)])) {
      const operations = routes.get(key) ?? new Map(), names = operations.get(op.op) ?? new Set();
      if (env) names.add(env.name);
      operations.set(op.op, names); routes.set(key, operations);
    }
  }
  return { services: candidates, routes };
}
// Each route location a service owns: a parent contract does not own routes
// inside a separately discovered nested service, even when an operation
// happens to have the same name.
function* ownedRouteLocations(index, service, routes = service.routes) {
  for (const route of routes) for (const raw of route.locations ?? [{ ...route, kind: 'definition', code_path: route.path }]) {
    const absolute = resolve(service.dir, raw.file);
    if (index.nearestService(absolute) !== resolve(service.dir)) continue;
    yield { route, raw, absolute, path: raw.code_path ?? route.path };
  }
}
// The one operation a route defines, when its key names exactly one.
const definedOperation = (permitted, method, path) => {
  const candidates = permitted?.get(keyOf(method, path));
  return candidates?.size === 1 ? [...candidates][0] : null;
};

function build(root, scan, options = {}) {
  const documents = new Map(), withheldPaths = new Set();
  const location = (directory, input, environments = [], state = 'current') => {
    const absolute = resolve(directory, input.file ?? ''), rel = portable(relative(root, absolute));
    const withheld = codePathWithheld(root, absolute);
    if (withheld) withheldPaths.add(absolute);
    const value = { file: withheld ? 'withheld' : rel,
      ...(Number.isSafeInteger(input.line) && input.line > 0 ? { line: input.line } : {}),
      kind: input.kind ?? 'definition', state,
      environments: [...new Set(environments.map(safeText))].sort(),
      ...(typeof input.code_path === 'string' ? { code_path: safeText(input.code_path.split(/[?#]/u)[0]) } : {}),
      ...(withheld ? { withheld: true } : {}) };
    locationIdentities.set(value, `${absolute}\u0000${input.line ?? ''}\u0000${value.kind}\u0000${input.code_path ?? ''}\u0000${state}`);
    locationFiles.set(value, absolute);
    return value;
  };
  const catalog = stackCatalog(root), stackRows = [];
  for (const row of catalog.stacks) {
    const scope = { root, stack: row.name, contextFile: `${row.relativeFolder}/${CONTEXT_BASENAME}` };
    const state = readCodeContext(root, row.name, () => withStackScope(scope, () => readContextState(root)));
    stackRows.push({ name: row.name, row, context: state.state === 'healthy' ? state.snapshot.ctx : null,
      ...stackBinding(row.folder, row.document) });
  }
  if (!catalog.stacks.length) {
    const state = readCodeContext(root, null, () => withStackScope(null, () => readContextState(root)));
    // Explicit survey generation supplies structural config read inside its
    // bounded repository inventory. It must not resolve credentials or follow
    // an environment file. Existing request/lookup callers retain their path.
    let config; try { config = Object.hasOwn(options, 'legacyConfig')
      ? options.legacyConfig ?? {} : withStackScope(null, () => resolveConfig(root)); } catch { config = {}; }
    const ctx = state.state === 'healthy' ? state.snapshot.ctx : null;
    if (ctx || config.contract) stackRows.push({ name: '', context: ctx, ...legacyBinding(root, config, ctx) });
  }

  const model = { label: 'declared by code', stacks: {}, unmatched: { routes: [], hosts: [], operations: [] }, summary: {} };
  const internal = new Map(), targets = new Map();
  const index = serviceIndex(root, scan, documents), serviceRows = index.services;

  for (const row of stackRows) {
    const operations = new Map(), contracts = new Set([row.contract, ...row.environments.map(env => env.contract)].filter(Boolean));
    for (const file of contracts) for (const op of readDocument(scan, file, documents)?.operations ?? []) operations.set(op.op, op);
    for (const op of Object.keys(row.context?.operations ?? {})) {
      const match = METHODS.exec(op); if (match && !operations.has(op)) operations.set(op, { op, method: match[1], path: match[2] });
    }
    const code = { label: 'declared by code', operations: {}, called_from: [], summary: {} }, records = new Map();
    for (const op of operations.values()) {
      const value = emptyCode(); records.set(op.op, value);
      const label = safeText(op.op); let display = label;
      for (let n = 2; Object.hasOwn(code.operations, display); n++) display = `${label} ${n}`;
      safeAssign(code.operations, display, value);
    }
    safeAssign(model.stacks, safeText(row.name), code);
    internal.set(row.name, { ...row, code, records, operations, contracts });
    for (const environment of row.environments) {
      const hp = hostPort(environment.baseUrl); if (!hp) continue;
      const contract = readDocument(scan, environment.contract, documents);
      const prefix = environment.contractPathPrefix?.replace(/\/+$/u, '') ?? '';
      const routes = (contract?.operations ?? [...operations.values()]).map(op => ({ ...op, endpointPath: `${prefix}${op.path}` }));
      const mount = contractMount({ routes, ...(prefix ? { pathPrefix: prefix } : {}) }, environment.baseUrl);
      const matching = new Map();
      for (const op of routes) {
        const key = keyOf(op.method, `${mount}${op.endpointPath}`);
        (matching.get(key) ?? matching.set(key, []).get(key)).push(op.op);
      }
      (targets.get(hp) ?? targets.set(hp, []).get(hp)).push({ stack: row.name, environment: environment.name,
        basePath: new URL(environment.baseUrl).pathname.replace(/\/+$/u, ''), matching });
    }
  }

  const boundServices = new Map();
  for (const row of internal.values()) for (const file of row.contracts) {
    const data = readDocument(scan, file, documents); if (!data) continue;
    const binding = contractBinding(index, row, file, data); if (!binding) continue;
    for (const service of binding.services) {
      const stacks = boundServices.get(service) ?? new Map();
      const routes = stacks.get(row.name) ?? new Map();
      for (const [key, operations] of binding.routes) {
        const merged = routes.get(key) ?? new Map();
        for (const [op, names] of operations) merged.set(op, new Set([...(merged.get(op) ?? []), ...names]));
        routes.set(key, merged);
      }
      stacks.set(row.name, routes); boundServices.set(service, stacks);
    }
  }
  const allRoutes = new Map();
  for (const service of serviceRows) for (const { route, raw, absolute, path } of ownedRouteLocations(index, service)) {
    const loc = location(service.dir, raw), identity = `${absolute}\u0000${raw.line ?? ''}\u0000${keyOf(route.method, path)}`;
    let record = allRoutes.get(identity);
    if (!record) { record = { route: { ...route, path }, loc, matched: false }; allRoutes.set(identity, record); }
    if (raw.reason ?? route.reason) continue;
    for (const [name, permitted] of boundServices.get(service) ?? []) {
      const defined = definedOperation(permitted, route.method, path); if (!defined) continue;
      const [op, environments] = defined, row = internal.get(name);
      addLocation(row.records.get(op).defined_in, location(service.dir, raw, [...environments])); record.matched = true;
    }
  }
  // The legacy service detector deliberately suppresses one-route undocumented
  // services. CODE-1 still names those declarations as unmatched locations.
  for (const route of extractRoutes(root)) for (const raw of route.locations ?? [route]) {
    const path = raw.code_path ?? route.path;
    const identity = `${resolve(root, raw.file)}\u0000${raw.line ?? ''}\u0000${keyOf(route.method, path)}`;
    if (!allRoutes.has(identity)) allRoutes.set(identity, { route: { ...route, path }, loc: location(root, raw), matched: false });
  }
  for (const { route, loc, matched } of allRoutes.values()) if (!matched)
    model.unmatched.routes.push({ method: route.method, path: safeText(route.path), ...loc,
      reason: route.reason ? 'unresolved-route' : 'no-unique-bound-operation' });

  const refs = upstreamUrls(root, null), calls = upstreamCalls(root, new Map([...targets.keys()].map(key => [key, true])));
  const addReference = (hp, raw) => {
    const candidates = (targets.get(hp) ?? []).filter(target => {
      const path = raw.path ?? '/';
      return !target.basePath || path === target.basePath || path.startsWith(`${target.basePath}/`);
    });
    const names = new Set(candidates.map(candidate => candidate.stack));
    if (names.size === 1) {
      const row = internal.get([...names][0]);
      addLocation(row.code.called_from, location(root, raw, candidates.map(candidate => candidate.environment)));
    } else model.unmatched.hosts.push({ host: safeText(hp), ...location(root, raw),
      reason: names.size > 1 ? 'ambiguous-stack' : targets.has(hp) ? 'base-path-unresolved' : 'no-stack' });
  };
  for (const reference of refs) for (const raw of reference.locations ?? [reference]) addReference(reference.hostPort, raw);
  for (const [hp, found] of calls) for (const call of found) for (const raw of call.locations ?? [call]) {
    const path = raw.code_path !== undefined ? compose(raw.base_path ?? '', raw.code_path) : raw.request_path ?? call.path;
    // Building a URL names a dependency; it does not establish a request to
    // an operation. Preserve that location at the stack/reference level only.
    if (raw.kind !== 'request') { addReference(hp, { ...raw, path, kind: 'binding' }); continue; }
    const candidates = (targets.get(hp) ?? []).flatMap(target => (target.matching.get(keyOf(call.method, path)) ?? [])
      .map(op => ({ ...target, op })));
    const identities = new Set(candidates.map(candidate => `${candidate.stack}\u0000${candidate.op}`));
    if (identities.size !== 1) continue;
    const selected = candidates[0], row = internal.get(selected.stack);
    addLocation(row.records.get(selected.op).called_from, location(root, { ...raw, kind: 'request' }, candidates.map(candidate => candidate.environment)));
  }

  for (const row of internal.values()) {
    let unmatchedOperations = 0;
    // Every location is one this scan found. The file stored in an
    // operation's source_file was chosen by name at setup; it steers the
    // staleness grade only and is never a code location.
    for (const [op, code] of row.records) {
      if (![...code.defined_in, ...code.called_from].some(loc => loc.state === 'current')) {
        model.unmatched.operations.push({ stack: safeText(row.name), operation: safeText(op), reason: 'no-current-code-location' });
        unmatchedOperations++;
      }
    }
    const locations = [...row.code.called_from, ...[...row.records.values()].flatMap(code => [...code.defined_in, ...code.called_from])];
    for (const code of row.records.values()) for (const key of ['defined_in', 'called_from']) code[key].sort((a, b) => locationKey(a).localeCompare(locationKey(b)));
    row.code.called_from.sort((a, b) => locationKey(a).localeCompare(locationKey(b)));
    row.code.summary = { operations: row.records.size,
      defined_locations: [...row.records.values()].reduce((n, code) => n + code.defined_in.length, 0),
      call_sites: row.code.called_from.length,
      operation_call_sites: [...row.records.values()].reduce((n, code) => n + code.called_from.length, 0),
      unmatched_operations: unmatchedOperations,
      withheld_paths: unique(locations.filter(loc => loc.withheld), loc => locationFiles.get(loc)).length };
  }
  model.summary = { stacks: stackRows.length, operations: [...internal.values()].reduce((n, row) => n + row.records.size, 0),
    defined_locations: [...internal.values()].reduce((n, row) => n + row.code.summary.defined_locations, 0),
    call_sites: unique([...internal.values()].flatMap(row => row.code.called_from), loc => locationIdentities.get(loc) ?? locationKey(loc)).length,
    operation_call_sites: [...internal.values()].reduce((n, row) => n + row.code.summary.operation_call_sites, 0),
    unmatched_routes: model.unmatched.routes.length, unmatched_hosts: model.unmatched.hosts.length,
    unmatched_operations: model.unmatched.operations.length, withheld_paths: withheldPaths.size };
  indexes.set(model, internal);
  return model;
}

/** Read only repository files; no remote discovery and no persisted cache. */
export function codeLocations(root) {
  root = resolve(root);
  const active = invocations.getStore();
  if (active?.root !== root) return withCodeLocations(root, () => codeLocations(root));
  return active.model ??= build(root, active.scan, active.options);
}

/** The exact operation only: a sibling's host match never supplies locations. */
export function forOperationCode(root, stack, operation) {
  const model = codeLocations(root);
  return indexes.get(model)?.get(stack ?? '')?.records.get(operation) ?? emptyCode();
}

/** Served here: the stack's contract is, by path or by exact bytes, the
 *  contract of exactly one service the source scan discovers in this
 *  repository. This is the binding rule above, applied to one contract.
 *  `binding` is a stack's { contract, environments } (see stackBinding);
 *  `bytes` reads a contract that is not on disk yet (stack import plans
 *  before it writes). Returns null when the stack is not served here;
 *  otherwise the service directory, whether a file belongs to it (the
 *  nearest-service rule) and, per operation, the files where this scan
 *  found its definition. Reads repository files only; sends nothing. */
export function servedHere(root, binding, { bytes } = {}) {
  root = resolve(root);
  // An environment file is never needed to find routes or contracts.
  return withCodeLocations(root, () => {
    const scan = invocations.getStore().scan, documents = new Map(), file = binding?.contract ? resolve(binding.contract) : null;
    if (!file) return null;
    const data = bytes === undefined ? readDocument(scan, file, documents) : contractIdentity(Buffer.from(bytes).toString('utf8'));
    if (!data) return null;
    const index = serviceIndex(root, scan, documents, { routes: false });
    const bound = contractBinding(index, { environments: binding.environments ?? [] }, file, data);
    if (!bound) return null;
    const directory = resolve(bound.services[0].dir), definitions = new Map();
    for (const service of bound.services) for (const { route, raw, absolute, path } of ownedRouteLocations(index, service, extractRoutes(service.dir))) {
      if (raw.reason ?? route.reason) continue;
      const defined = definedOperation(bound.routes, route.method, path); if (!defined) continue;
      const files = definitions.get(defined[0]) ?? new Set();
      files.add(relative(root, absolute)); definitions.set(defined[0], files);
    }
    return { directory, owns: absolute => index.nearestService(resolve(root, absolute)) === directory, definitions };
  }, { excludeEnvironmentFiles: true });
}

/** The one writer of the hint stored in an operation's source_file, for
 *  init, connect, stack add and stack import. A stack not served here gets
 *  null on every operation. For a stack served here, the file where this
 *  scan found the operation's definition, when it found it in exactly one
 *  file; otherwise the name score among that service's own files, with a
 *  tie storing nothing. The hint steers the staleness grade only. */
export function sourceHints(root, binding, operations, options = {}) {
  root = resolve(root);
  const hints = new Map(operations.map(({ op }) => [op, null]));
  const served = servedHere(root, binding, options);
  if (!served) return hints;
  const sources = new Map([...mapSourceFiles(root)].filter(([file]) => served.owns(resolve(root, file))));
  for (const { op, path } of operations) {
    const found = served.definitions.get(op);
    hints.set(op, found?.size === 1 ? [...found][0] : sourceFileFor(path, sources));
  }
  return hints;
}

/** The binding of the stack a command runs in: its scope's folder and
 *  document, or the single store's structural configuration. */
export function scopeBinding(root, scope, config) {
  return scope ? stackBinding(scope.folder, scope.document) : legacyBinding(resolve(root), config ?? {}, null);
}
