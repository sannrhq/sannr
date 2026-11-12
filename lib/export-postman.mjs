// A suite, or the saved requests of one stack, as a Postman Collection v2.1
// document — and the report of everything that format could not carry.
//
// Import was one way: a team could move its collections in and never hand one
// back to a colleague or customer who stayed on the original client. This is
// the way back, and it is held to the importer's own standard. The deliverable
// is the pair: the collection, and the REPORT that names each item left out or
// written with a loss, with the reason.
//
// Rules, each pinned by a test:
//   - Nothing private leaves. The input is committed structure only: the suite
//     file, saved-request documents, credential REFERENCES, stack.json, and
//     what an import recorded beside the suite: the NAME of its base URL
//     variable, and where each environment's base URL came from. Evidence,
//     environment files and input files are never opened, and no credential
//     value or environment value is written. A credential becomes
//     `{{ENV_VAR_NAME}}` inside an auth block; a base URL becomes a variable
//     (`{{baseUrl}}`, or the name the team's Postman environments use); an
//     input becomes a variable with an empty value.
//   - A host comes back only when the collection itself held it. The base URL
//     variable of a suite gets a value in one case: the import recorded that
//     the environment's base URL came from the collection, and that
//     environment in stack.json still holds a URL with the recorded digest.
//     A host an environment file or a globals file supplied never leaves, and
//     neither does one the stack was pointed at by hand. A request that
//     never had that host (one the import recorded as naming no host, or as
//     opening with a variable that is not the base URL variable) is not
//     written under a variable that carries it: it is left out and named, or,
//     where no other request is under the variable, written as before with
//     no value. Every other case
//     writes the variable with no value, and the report says which condition
//     failed. Requests are `{{baseUrl}}<path>` either way.
//   - A second import finds what the first one wrote. The collection's own
//     auth block names the credential reference of the stack environment the
//     suite runs against, which is where an import reads an environment's
//     reference from, and only a request that differs carries a block.
//   - Assertions are written only in forms the importer reads back. Each
//     generated script is handed to the importer's own translateTests before
//     it is written; if the reading differs from the clause, the clause goes to
//     the report instead. The importer is the oracle, so the two cannot drift.
//   - A request that cannot be said faithfully is left out, never approximated:
//     a non-HTTP protocol, a multipart or file body, a credential-shaped value.
//     A request that can be said but loses something around it (an unreadable
//     assertion, polling, pagination) is written and the loss is named.
//   - Deterministic: the same input produces the same bytes. No generated ids,
//     no timestamps.
//
// Pure functions; the CLI resolves paths and writes the one file.

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { OPERATORS } from './assertions.mjs';
import { parseAuthReference } from './auth-reference.mjs';
import { SECRET_HEADERS, CREDENTIAL_SHAPED_HEADER, SECRET_PARAMS } from './curl.mjs';
import { translateTests, OBSERVED_TEST_MARKER } from './import.mjs';
import { credentialNamed } from './local-variables.mjs';
import { containsBodyFileReference } from './request-input-schema.mjs';
import { suiteSecretProblems } from './suites.mjs';
import { redactMetadataSecrets, secretIn } from './verdicts.mjs';

export const POSTMAN_COLLECTION_SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';
export const POSTMAN_EXPORT_FORMAT = 'postman-collection-v2.1';
// The one base-URL variable name the importer hoists without a declaration.
const BASE_VARIABLE = 'baseUrl';
// What a recorded base URL variable name may be: the names an environment's
// local file can hold, which is what the import that recorded it accepts.
const BASE_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const HTTP_METHOD = /^[A-Z]{1,24}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const credentialName = name => SECRET_HEADERS.test(name) || CREDENTIAL_SHAPED_HEADER.test(name) || SECRET_PARAMS.test(name);
// A report names fields and reasons, never a value: bound it, drop control
// characters, and withhold anything that looks like a credential.
const label = text => String(redactMetadataSecrets(String(text))).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120);

// What a collection never holds, whatever the source. Stated in every report
// so an empty loss table is not read as "everything came across".
const WITHHELD_BY_DESIGN = Object.freeze([
  { what: 'API context notes and observations', reason: 'Collection v2.1 has no field for recorded API knowledge; it stays in the knowledge file' },
  { what: 'request evidence and recorded responses', reason: 'private local records; export never reads them' },
  { what: 'credential values and environment values', reason: 'references become variables with no value; base URLs, static headers and environment variable values are never written' },
]);
// The same for a suite, where one base URL may be written (see baseValueChoice).
const SUITE_WITHHELD_BY_DESIGN = Object.freeze([
  ...WITHHELD_BY_DESIGN.slice(0, -1),
  { what: 'credential values and environment values', reason: 'references become variables with no value; credential values, static headers and environment variable values are never written; a base URL is written only when the imported collection itself held it and the stack environment still points there' },
]);

// --- placeholders ------------------------------------------------------------
// The suite runner resolves `{name}` from environment variables and earlier
// captures. These are the runner's own two spellings (path, and everything
// else), so a string is converted exactly where the runner would substitute.
const PLACEHOLDER = /(?<!\{)\{([A-Za-z_$][\w.$\[\]-]*)\}(?!\})/gu;
const PATH_PLACEHOLDER = /(?<!\{)\{([^{}]+)\}(?!\})/gu;
const purePlaceholder = value => typeof value === 'string' && /^\{[A-Za-z_$][\w.$\[\]-]*\}$/.test(value);
const mentionsPlaceholder = value => typeof value === 'string' ? /(?<!\{)\{[A-Za-z_$][\w.$\[\]-]*\}(?!\})/u.test(value)
  : Array.isArray(value) ? value.some(mentionsPlaceholder) : object(value) ? Object.values(value).some(mentionsPlaceholder) : false;

class Draft {
  // `named` is every variable a placeholder, an input or another stack's base
  // URL uses: the names the suite's own base URL variable must not take.
  // `underBase` is every base URL variable a request was written under.
  constructor() { this.variables = new Map(); this.credentialVariables = new Set(); this.named = new Set(); this.underBase = new Set(); }
  declare(name, meta) { this.named.add(name); this.put(name, meta); }
  declareBase(name) { this.underBase.add(name); this.put(name); }
  put(name, { type, description } = {}) {
    const known = this.variables.get(name);
    if (!known) { this.variables.set(name, { type, description }); return; }
    // Inputs that share a name share one collection variable. Two different
    // declared types cannot both be stated, so the variable becomes untyped.
    if (type !== undefined && known.type !== undefined && known.type !== type) known.type = 'any';
    else known.type ??= type;
    known.description ??= description;
  }
  template(text, item, pattern = PLACEHOLDER) {
    if (text.includes('{{')) item.literalBraces = true;
    return text.replace(pattern, (_, name) => { this.declare(name); return `{{${name}}}`; });
  }
}

// --- assertions --------------------------------------------------------------
// One suite clause → the statements of one pm.test, plus the clauses the
// importer must read back from them. Nothing here decides readability on its
// own authority: `readable` below asks the importer.

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const INDEX = /^(?:0|[1-9]\d*)$/;
const TYPES = new Set(['string', 'number', 'boolean', 'object', 'array', 'null']);
const TARGETS = ['status', 'header', 'json'];

/** A dotted suite path as a response accessor, or null when a segment is not a
 *  plain field name or a canonical array index. */
function selector(segments) {
  let out = 'pm.response.json()';
  for (const segment of segments) {
    if (IDENTIFIER.test(segment)) out += `.${segment}`;
    else if (INDEX.test(segment)) out += `[${segment}]`;
    else return null;
  }
  return out;
}

/** An expected value as script source. Only what the importer's literal reader
 *  accepts: a JSON string, a plain decimal number, a boolean or null. */
function literalSource(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean' || value === null) return String(value);
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0) && /^-?\d+(?:\.\d+)?$/.test(String(value))) return String(value);
  return null;
}

// The importer reads header names and `include` text between plain quotes with
// no escape handling, so a quote, backslash or control character has no exact
// spelling there.
const plainQuoted = text => typeof text === 'string' && text.length > 0 && !/["\\\x00-\x1f\x7f\u2028\u2029]/.test(text) ? `"${text}"` : null;

/** The literal a `^.*….*$` contains-pattern stands for, or null. The inverse of
 *  the importer's own escaping, checked by escaping the result again. */
function containedLiteral(pattern) {
  if (typeof pattern !== 'string' || !pattern.startsWith('^.*') || !pattern.endsWith('.*$') || pattern.length < 6) return null;
  const inner = pattern.slice(3, -3), text = inner.replace(/\\(.)/gs, '$1');
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') === inner ? text : null;
}

function clauseTest(clause) {
  if (!object(clause)) return { reason: 'the clause is not an assertion object' };
  const targets = TARGETS.filter(key => key in clause);
  if (targets.length > 1) return { reason: 'the clause names more than one target' };
  const stray = Object.keys(clause).filter(key => !TARGETS.includes(key) && !Object.hasOwn(OPERATORS, key));
  if (stray.length) return { reason: 'the clause carries a key that is not an assertion operator' };
  const target = targets[0] ?? 'json', ops = Object.keys(clause).filter(key => Object.hasOwn(OPERATORS, key));
  // A placeholder in a clause is resolved by the suite runner at run time. A
  // script literal would compare against the braces themselves.
  if (Object.values(clause).some(mentionsPlaceholder))
    return { reason: 'the expected value uses a placeholder the suite runner resolves at run time' };
  const statements = [], reading = [], said = [];
  const unreadable = what => ({ reason: `${what} has no script form the importer reads back` });

  if (target === 'status') {
    if (!ops.length) {
      if (!Number.isInteger(clause.status) || clause.status < 100 || clause.status > 999) return unreadable('this status assertion');
      return { name: `status is ${clause.status}`, statements: [`pm.response.to.have.status(${clause.status})`], reading: [{ status: clause.status }] };
    }
    for (const op of ops) {
      const expected = clause[op];
      if (op === 'equals' && Number.isInteger(expected) && expected >= 100 && expected <= 999) {
        statements.push(`pm.response.to.have.status(${expected})`); reading.push({ status: expected }); said.push(`is ${expected}`);
      } else if ((op === 'gt' || op === 'lt') && Number.isSafeInteger(expected) && expected >= 0) {
        statements.push(`pm.expect(pm.response.code).to.be.${op === 'gt' ? 'above' : 'below'}(${expected})`);
        reading.push({ status: true, [op]: expected }); said.push(`is ${op === 'gt' ? 'above' : 'below'} ${expected}`);
      } else return unreadable(`status ${op}`);
    }
    return { name: `status ${said.join(' and ')}`, statements, reading };
  }

  if (target === 'header') {
    const quoted = plainQuoted(clause.header);
    if (!quoted || !ops.length) return unreadable('this header assertion');
    for (const op of ops) {
      const expected = clause[op], got = `pm.expect(pm.response.headers.get(${quoted}))`;
      if (op === 'exists' && expected === true) {
        statements.push(`pm.response.to.have.header(${quoted})`); reading.push({ header: clause.header, exists: true }); said.push('is present');
      } else if (op === 'equals' && literalSource(expected) !== null) {
        statements.push(`${got}.to.eql(${literalSource(expected)})`); reading.push({ header: clause.header, equals: expected }); said.push('equals the expected value');
      } else if (op === 'matches' && plainQuoted(containedLiteral(expected))) {
        statements.push(`${got}.to.include(${plainQuoted(containedLiteral(expected))})`); reading.push({ header: clause.header, matches: expected }); said.push('contains the expected text');
      } else return unreadable(`header ${op}`);
    }
    return { name: `header ${clause.header} ${said.join(' and ')}`, statements, reading };
  }

  const path = clause.json === undefined || clause.json === null ? '' : clause.json;
  if (typeof path !== 'string' || !ops.length) return unreadable('this JSON assertion');
  const segments = path === '' ? [] : path.split('.'), whole = selector(segments);
  for (const op of ops) {
    const expected = clause[op], one = { json: path, [op]: expected };
    if (op === 'exists' && expected === true && segments.length) {
      // `have.property` is the exact reading of "the key is present": unlike
      // `exist` it does not fail on a null value, and the last segment may be
      // any key the dotted path can hold.
      const parent = selector(segments.slice(0, -1));
      if (parent === null) return unreadable('this JSON path');
      statements.push(`pm.expect(${parent}).to.have.property(${JSON.stringify(segments.at(-1))})`); said.push('is present');
    } else if (whole === null) return unreadable('this JSON path');
    else if (op === 'exists' && typeof expected === 'boolean') {
      statements.push(`pm.expect(${whole}).to.${expected ? '' : 'not.'}exist`); said.push(expected ? 'is present' : 'is absent');
    } else if (op === 'type' && TYPES.has(expected)) {
      statements.push(`pm.expect(${whole}).to.be.${/^[aeiou]/.test(expected) ? 'an' : 'a'}(${JSON.stringify(expected)})`); said.push(`is ${/^[aeiou]/.test(expected) ? 'an' : 'a'} ${expected}`);
    } else if ((op === 'equals' || op === 'not_equals') && literalSource(expected) !== null) {
      statements.push(`pm.expect(${whole}).to.${op === 'equals' ? '' : 'not.'}eql(${literalSource(expected)})`); said.push(op === 'equals' ? 'equals the expected value' : 'does not equal the expected value');
    } else return unreadable(op === 'equals' || op === 'not_equals' ? `JSON ${op} with an object, array or non-decimal number` : `JSON ${op}`);
    reading.push(one);
  }
  return { name: `json ${path || 'body'} ${said.join(' and ')}`, statements, reading };
}

const testLines = ({ name, statements }) => [`pm.test(${JSON.stringify(name)}, function () {`, ...statements.map(line => `    ${line};`), '});'];
// The check that makes "a form the importer recognizes" a fact instead of a
// promise: its reading of the generated lines must be exactly the clauses.
const readsAs = (lines, reading) => { try { return isDeepStrictEqual(translateTests(lines).expect, reading); } catch { return false; } };
const readable = (lines, reading) => { try { return translateTests(lines).manual.length === 0 && readsAs(lines, reading); } catch { return false; } };

/** A step's `expect` → test-script lines, with every clause that cannot be read
 *  back named as a loss. */
function testScript(expect, losses, provenance = []) {
  const lines = [], reading = [], writtenIndexes = [];
  let leftOut = 0;
  for (const [index, clause] of (Array.isArray(expect) ? expect : []).entries()) {
    const made = clauseTest(clause);
    // A check that capture observed keeps its label in the test's name, the
    // one place a collection has for it.
    if (made.reason === undefined && provenance?.[index] === 'observed') made.name = `${OBSERVED_TEST_MARKER}${made.name}`;
    if (made.reason === undefined && !readable(testLines(made), made.reading)) made.reason = 'the importer does not read the generated script back as this clause';
    if (made.reason !== undefined) { leftOut++; losses.push({ what: `assertion ${index + 1}`, reason: made.reason }); continue; }
    lines.push(...testLines(made)); reading.push(...made.reading); writtenIndexes.push(index);
  }
  return { lines, reading, writtenIndexes, leftOut };
}

// A capture binds a response value for later steps. This is the one statement
// shape the importer names as a capture; the path must be plain field names.
function captureLines(capture, losses) {
  const lines = [], written = new Set();
  for (const [name, path] of Object.entries(object(capture) ? capture : {})) {
    if (IDENTIFIER.test(name) && typeof path === 'string' && path.split('.').every(segment => IDENTIFIER.test(segment))) {
      lines.push(`pm.collectionVariables.set(${JSON.stringify(name)}, pm.response.json().${path});`); written.add(name);
    } else losses.push({ what: `capture '${label(name)}'`, reason: 'its name or response path has no script form the importer names as a capture' });
  }
  return { lines, written };
}

// --- auth --------------------------------------------------------------------

/** A credential reference → a Collection auth block that names variables. */
function authBlock(reference) {
  if (reference === 'none') return { block: { type: 'noauth' }, variables: [] };
  const auth = parseAuthReference(reference);
  const attribute = (key, value) => ({ key, value, type: 'string' }), variable = name => `{{${name}}}`;
  if (auth?.scheme === 'bearer') return { block: { type: 'bearer', bearer: [attribute('token', variable(auth.envVar))] }, variables: [auth.envVar] };
  if (auth?.scheme === 'header' || auth?.scheme === 'query')
    return { block: { type: 'apikey', apikey: [attribute('key', auth.name ?? auth.param), attribute('value', variable(auth.envVar)), attribute('in', auth.scheme)] }, variables: [auth.envVar] };
  if (auth?.scheme === 'basic')
    return { block: { type: 'basic', basic: [attribute('username', variable(auth.usernameEnv)), attribute('password', variable(auth.passwordEnv))] }, variables: [auth.usernameEnv, auth.passwordEnv] };
  // Nothing is written for OAuth, so its variables are not "referenced" in the
  // file; the reason names them so the person knows what the suite reads.
  if (auth?.scheme === 'oauth') return { reason: `an OAuth client-credentials reference (${auth.clientIdEnv}, ${auth.clientSecretEnv}) needs a token endpoint, which is environment configuration; set up OAuth 2.0 in Postman`, variables: [] };
  return { reason: 'its authentication is not a supported credential reference', variables: [] };
}

/** Committed stack files → the credential reference a step would run under.
 *  `catalog` is stackCatalog's result: stack.json documents, nothing resolved
 *  from an environment file or a process variable. `{ bare: true }` is an
 *  environment that is configured and holds no reference: a step there is
 *  known to run with no credential, which is not the same as not knowing. */
export function stackAuthResolver(catalog) {
  const rows = catalog?.stacks ?? [];
  return ({ stack, environment } = {}) => {
    const row = stack !== undefined ? rows.find(candidate => candidate.name === stack)
      : catalog?.defaults?.default_stack !== undefined ? rows.find(candidate => candidate.name === catalog.defaults.default_stack)
      : rows.length === 1 ? rows[0] : undefined;
    if (!row) return stack !== undefined ? { missing: stack } : {};
    const selected = row.document.environments?.[environment ?? row.document.default_environment];
    if (typeof selected?.auth === 'string' && selected.auth) return { reference: selected.auth };
    return object(selected) ? { bare: true } : {};
  };
}

/** The name the suite's base URL variable gets. `recorded` is what the CLI
 *  read from the import's record of the suite's environments: `{ state: 'none' }`,
 *  `{ state: 'unreadable' }` or `{ state: 'recorded', name }`. A name that is
 *  refused is never used and, when it cannot be a name at all, never repeated. */
function baseVariableChoice(recorded) {
  const fallback = (reason, refused = true) => ({ name: BASE_VARIABLE, basis: 'default', reason, ...(refused ? { refused } : {}) });
  if (!object(recorded) || recorded.state === 'none') return fallback('no import recorded a base URL variable name for this suite', false);
  if (recorded.state !== 'recorded') return fallback('the import\'s record of this suite\'s environments could not be read');
  const { name } = recorded;
  if (typeof name !== 'string' || !BASE_VARIABLE_NAME.test(name) || secretIn(name)) return fallback('the recorded name cannot be written as a variable name');
  if (credentialNamed(name)) return fallback(`the recorded name '${name}' reads like a credential`);
  return { name, basis: 'recorded' };
}

// --- the base URL variable's value ---------------------------------------------
// With no base URL written at all, a collection that spelled out its own host
// came back with requests under a variable nothing defined. The host is given
// back in exactly one case, and each condition below withholds it.

const sha256 = text => createHash('sha256').update(text).digest('hex');
const HEX_DIGEST = /^[a-f0-9]{64}$/;
const BASE_URL_SOURCES = new Set(['collection', 'environment', 'globals']);
const HOSTLESS_NAMED = 10;

/** Committed stack files → the base URL of the stack environment a suite runs
 *  against: the one it names, else the stack's default. Unlike a credential
 *  reference, this is never read for a stack the suite does not name. */
export function stackBaseUrlResolver(catalog) {
  const rows = catalog?.stacks ?? [], refused = new Set((catalog?.problems ?? []).map(problem => problem?.stack).filter(name => typeof name === 'string'));
  return ({ stack, environment } = {}) => {
    const row = rows.find(candidate => candidate.name === stack);
    if (!row) return { state: refused.has(stack) ? 'stack-unreadable' : 'stack-missing' };
    const name = environment ?? row.document.default_environment;
    if (typeof name !== 'string' || !name) return { state: 'no-environment' };
    const environments = row.document.environments;
    if (!object(environments) || !Object.hasOwn(environments, name) || !object(environments[name])) return { state: 'environment-missing', environment: name };
    return { state: 'configured', environment: name, baseUrl: environments[name].baseUrl };
  };
}

/** May this text be written as the value of a collection variable? An absolute
 *  http or https URL and nothing more: no user information, no query, no
 *  fragment, and nothing Postman would read as a variable. Whether it has the
 *  shape of a credential is asked once, of the finished file (see
 *  exportSuiteToPostman), by the guard every other string of it goes through. */
function writableBaseUrl(text) {
  if (typeof text !== 'string' || !text || text.length > 2048 || /[\s\x00-\x1f\x7f{}?#]/.test(text)) return false;
  if (!/^https?:\/\//i.test(text) || /^https?:\/\/[^/]*@/i.test(text)) return false;
  let url;
  try { url = new URL(text); } catch { return false; }
  return ['http:', 'https:'].includes(url.protocol) && Boolean(url.hostname) && !url.username && !url.password && !url.search && !url.hash;
}

/** Does a request or an auth block of the finished collection mention
 *  `{{name}}` anywhere but at the head of a request URL written under it? That
 *  is every other thing the name can be in this file: a placeholder and a
 *  credential variable are written as `{{name}}`, a request from the todo file
 *  passes an undefined `{{name}}` through as text, and a step may carry
 *  literal double braces. A value on the variable would be substituted there
 *  too. (Another stack's base URL variable never has this name: a recorded
 *  name it already has is not used, see exportSuiteToPostman.) */
function mentionedElsewhere(collection, name) {
  const mention = new RegExp(`\\{\\{\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\}\\}`), head = `{{${name}}}`;
  const pending = [collection.item, collection.auth];
  while (pending.length) {
    const node = pending.pop();
    if (typeof node === 'string') { if (mention.test(node)) return true; continue; }
    if (!node || typeof node !== 'object') continue;
    const underBase = typeof node.raw === 'string' && Array.isArray(node.host) && node.host.length === 1 && node.host[0] === head && node.raw.startsWith(head);
    for (const [key, child] of Object.entries(node)) {
      if (underBase && key === 'host') continue;
      pending.push(key, underBase && key === 'raw' ? child.slice(head.length) : child);
    }
  }
  return false;
}

/**
 * Whether the suite's base URL variable gets a value, and the one reason when
 * it does not. `record` is what the CLI read of the import's record beside the
 * suite: `{ state: 'none' | 'unreadable' }`, or `{ state: 'read', stack,
 * hostUnknown: [ids] | null, environments: [{ name, recorded, base_url }] }`. `baseUrlFor` answers, from
 * stackBaseUrlResolver, for the stack environment the suite runs against.
 * `underSuiteBase` is the ids of the requests written under the variable; the
 * record's `hostUnknown` says which of them never had the collection's host.
 * Returns `{ written: true, stack, environment, url }` or
 * `{ written: false, code, reason, stack?, environment?, requests?, ids? }`. A
 * reason names stacks, environments, variables and request ids, never a URL.
 * `request-host-unknown` is the one reason the caller can remove: it builds
 * the collection again without those requests (see exportSuiteToPostman).
 */
function baseValueChoice({ name, stack, suiteless, underBase, underSuiteBase = [], shared, record, baseUrlFor }) {
  const no = (code, reason, where = {}) => ({ written: false, code, reason, ...where });
  if (!underBase) return no('not-used', 'no request of this export is written under the base URL variable, so the file has no such variable');
  if (stack === undefined) return no('no-stack', `${suiteless ? 'the import left no suite file and its manifest names no stack' : 'the suite names no stack'}, so there is no stack environment to take a base URL from`);
  const where = { stack: label(stack) }, found = baseUrlFor ? baseUrlFor({ stack }) : { state: 'stack-missing' };
  if (found.environment !== undefined) where.environment = label(found.environment);
  if (found.state !== 'configured') return no('not-configured', {
    'stack-missing': `stack '${where.stack}' is not configured in this project`,
    'stack-unreadable': `the configuration of stack '${where.stack}' could not be read`,
    'no-environment': `the suite names no environment and stack '${where.stack}' has no default environment`,
    'environment-missing': `stack '${where.stack}' has no environment '${where.environment}'`,
  }[found.state], where);
  const of = `environment '${where.environment}' of stack '${where.stack}'`;
  if (!object(record) || record.state === 'none')
    return no('no-record', 'no import left a record of where this suite\'s base URL came from; a base URL is written only when an import recorded that the collection itself held it', where);
  // A record for another stack says nothing about this one's environments,
  // whatever their names.
  if (record.state !== 'read' || record.stack !== stack)
    return no('record-unreadable', record.state !== 'read' ? 'the import\'s record of this suite\'s environments could not be read' : `the import's record beside this suite is for another stack, not '${where.stack}'`, where);
  const entry = (Array.isArray(record.environments) ? record.environments : []).find(candidate => candidate?.name === found.environment);
  if (!entry) return no('environment-not-recorded', `the import's record of this suite has no entry for ${of}`, where);
  if (!entry.recorded || !Array.isArray(record.hostUnknown))
    return no('record-predates', `the import's record of this suite does not say where the base URL of ${of} came from, or which requests had it as their host; it was written before export gave a host back, so import the collection again to record it`, where);
  const fact = entry.base_url;
  if (fact === null) return no('no-base-url-resolved', `the last import of this suite resolved no base URL for ${of}`, where);
  if (!object(fact) || !BASE_URL_SOURCES.has(fact.source) || typeof fact.sha256 !== 'string' || !HEX_DIGEST.test(fact.sha256))
    return no('record-unreadable', `what the import's record says about the base URL of ${of} could not be read`, where);
  if (fact.source !== 'collection')
    return no(fact.source === 'globals' ? 'from-globals-file' : 'from-environment-file',
      `the base URL of ${of} came from ${fact.source === 'globals' ? 'a globals file' : 'an environment file'}, not from the collection, so it is not written`, where);
  if (typeof found.baseUrl !== 'string' || sha256(found.baseUrl) !== fact.sha256)
    return no('stack-moved', `${of} no longer holds the base URL the import resolved, so it is not the collection's own any more`, where);
  if (!writableBaseUrl(found.baseUrl))
    return no('url-not-written', `the base URL of ${of} is not one this rule writes: it must be an absolute http or https URL with no user information, query or fragment`, where);
  if (shared) return no('name-shared', `{{${label(name)}}} stands somewhere else in this export as well (a placeholder or a credential variable of that name, or text a request carries in double braces), and a value would be read there too`, where);
  // Last, because the caller can act on it: the environment's host is the
  // collection's own, which says nothing for a request the collection never
  // tied to it (its URL named no host, or opened with a variable nothing
  // defined). Its path is relative like any other, and one value on the
  // variable would send it to that host too. A step a person added is not on
  // the import's list and is theirs to place.
  const unknown = new Set(record.hostUnknown), hostless = underSuiteBase.filter(id => unknown.has(id));
  if (hostless.length) return no('request-host-unknown', `${hostless.length} request(s) written under {{${label(name)}}} had no host from the collection (${hostless.length === 1 ? 'its' : 'their'} URL named none, or opened with a variable nothing defined), so the collection's host was never ${hostless.length === 1 ? 'its' : 'theirs'}: ${hostless.slice(0, HOSTLESS_NAMED).map(label).join(', ')}${hostless.length > HOSTLESS_NAMED ? `, and ${hostless.length - HOSTLESS_NAMED} more` : ''}; no other request is written under the variable, so ${hostless.length === 1 ? 'it is' : 'they are'} written as before, with no value`, { ...where, requests: hostless.length, ids: hostless });
  return { written: true, ...where, url: found.baseUrl };
}

// --- one request -------------------------------------------------------------

function buildUrl(path, query, baseVariable) {
  const absolute = /^(https?):\/\/([^/?#]*)(.*)$/i.exec(path);
  const segments = rest => { const parts = rest.split('/'); return parts[0] === '' ? parts.slice(1) : parts; };
  const tail = query.length ? `?${query.map(({ key, value }) => `${key}=${value}`).join('&')}` : '';
  if (!absolute) {
    const rooted = path.startsWith('/') ? path : `/${path}`;
    return { raw: `{{${baseVariable}}}${rooted}${tail}`, host: [`{{${baseVariable}}}`], path: segments(rooted), ...(query.length ? { query } : {}) };
  }
  const [, protocol, authority, rest] = absolute, port = /:(\d+)$/.exec(authority);
  const host = port ? authority.slice(0, -port[0].length) : authority;
  return { raw: `${path}${tail}`, protocol: protocol.toLowerCase(), host: host.split('.'), ...(port ? { port: port[1] } : {}),
    path: segments(rest || '/'), ...(query.length ? { query } : {}) };
}

// A body field named like a credential keeps its place but never its literal:
// the value becomes a variable of the same name. A placeholder is already one.
const depthOf = (value, depth = 0) => depth > 64 || !value || typeof value !== 'object' ? depth
  : Math.max(depth, ...Object.values(value).map(child => depthOf(child, depth + 1)));
function bodyValue(value, draft, item) {
  if (typeof value === 'string') return draft.template(value, item);
  if (Array.isArray(value)) return value.map(child => bodyValue(child, draft, item));
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    if (credentialName(key) && !purePlaceholder(child)) {
      draft.declare(key);
      item.losses.push({ what: `body field '${label(key)}'`, reason: 'the field is credential-named; its literal was replaced by a variable of the same name' });
      return [key, `{{${key}}}`];
    }
    return [key, bodyValue(child, draft, item)];
  }));
}

const STEP_LOSSES = {
  wait_for: 'polling until a condition holds is done by the suite runner; Collection v2.1 has no field for it',
  paginate: 'following pages is done by the suite runner; Collection v2.1 has no field for it',
  idempotency_key: 'the suite runner sends it as an Idempotency-Key header; it is not written',
};
const STEP_CARRIED = new Set(['id', 'protocol', 'method', 'path', 'stack', 'environment', 'upstream', 'params', 'headers', 'body', 'body_type',
  'files', 'capture', 'expect', 'auth', 'prerequisites', 'assertion_provenance', 'graphql', 'rpc', 'grpc', 'websocket']);

/** One suite step → { id, names, status, losses, request?, event?, reference?, bare? }. */
// `unchecked` marks a request from the import's todo file: it has no check,
// or lacks the value of a variable, and is otherwise the request the
// collection wrote. A name nothing defines is still `{{name}}` there, the way
// the collection wrote it, so it is passed through and not declared: it comes
// back from an import as unresolved as it was.
function suiteStep(step, index, suite, draft, authFor, baseName, { unchecked = false, hostless = null } = {}) {
  const id = typeof step.id === 'string' && step.id ? step.id : `request-${index + 1}`;
  const names = id.split('/').filter(Boolean), item = { id, names: names.length ? names : [`request-${index + 1}`], status: 'written', losses: [] };
  const leaveOut = reason => ({ ...item, status: 'left-out', losses: [{ what: 'request', reason }] });

  const protocol = step.protocol ?? 'http';
  if (protocol !== 'http') return leaveOut(`protocol '${label(protocol)}' is not HTTP; this export writes HTTP requests only`);
  if (['graphql', 'rpc', 'grpc', 'websocket'].some(key => step[key] !== undefined)) return leaveOut('it carries a protocol-specific input; this export writes HTTP requests only');
  const method = String(step.method ?? 'GET').toUpperCase();
  if (typeof step.path !== 'string' || !step.path || !HTTP_METHOD.test(method)) return leaveOut('it has no usable method and path');
  if (step.files !== undefined || step.body_type === 'multipart') return leaveOut('a multipart body refers to local files, which a collection cannot carry');
  if (containsBodyFileReference(step.body)) return leaveOut('its body is read from a local file, which a collection cannot carry');
  const kind = step.body_type ?? 'json', hasBody = step.body !== undefined && step.body !== null;
  if (hasBody && kind !== 'json' && kind !== 'form') return leaveOut(`body type '${label(kind)}' has no export form`);
  if (hasBody && kind === 'form' && !object(step.body)) return leaveOut('its form body is not a map of fields');
  if (depthOf(step.body) > 64) return leaveOut('its body is nested deeper than 64 levels');
  if (/^https?:\/\/[^/?#]*@/i.test(step.path)) return leaveOut('its URL carries user information');

  // Credential-named headers and query parameters are dropped by name; the
  // value is never looked at. What remains goes through the same guard that
  // `suite save` applies, and a step it would refuse is not exported.
  const headers = {}, params = {};
  for (const [key, value] of Object.entries(object(step.headers) ? step.headers : {})) {
    if (SECRET_HEADERS.test(key) || CREDENTIAL_SHAPED_HEADER.test(key)) item.losses.push({ what: `header '${label(key)}'`, reason: 'the header is credential-named; it is not written, and authentication is exported as a reference' });
    else headers[key] = value;
  }
  for (const [key, value] of Object.entries(object(step.params) ? step.params : {})) {
    if (SECRET_PARAMS.test(key)) item.losses.push({ what: `query parameter '${label(key)}'`, reason: 'the parameter is credential-named; it is not written, and authentication is exported as a reference' });
    else params[key] = value;
  }
  const [bare, inline = ''] = step.path.split('#')[0].split(/\?(.*)/s);
  const inlineQuery = [...new URLSearchParams(inline)].filter(([key]) => !Object.hasOwn(params, key));
  if (inlineQuery.some(([key]) => SECRET_PARAMS.test(key))) return leaveOut('its path carries a credential-named query parameter');
  const guarded = suiteSecretProblems({ requests: [{ ...step, path: bare, headers, params: { ...Object.fromEntries(inlineQuery), ...params } }] });
  if (guarded.length) return leaveOut(`it carries ${guarded[0].what}; a step with a credential-shaped value is not exported`);

  const own = step.stack ?? step.upstream, shared = suite.stack ?? suite.upstream;
  // The suite's own stack is behind the suite's base URL variable. A step that
  // names another stack has another host, so it gets a variable of its own.
  const otherStack = own !== undefined && own !== shared;
  const baseVariable = otherStack ? `${BASE_VARIABLE}_${String(own).replace(/[^A-Za-z0-9_]/g, '_')}` : baseName;
  // Under the suite's own base URL variable: a relative path of the suite's stack.
  const underSuiteBase = !/^https?:\/\//i.test(bare) && !otherStack;
  // `hostless`: requests under that variable that the import recorded as
  // having no host of their own, when this export writes the collection's
  // host as the variable's value. Written under it, such a request would be
  // sent to that host.
  if (hostless?.has(id))
    return leaveOut('the collection gave it no host of its own, and this export writes the collection\'s host as the value of the base URL variable; under that variable it would be sent to that host, so it is left out');
  if (underSuiteBase) draft.declareBase(baseVariable); else if (otherStack && !/^https?:\/\//i.test(bare)) draft.declare(baseVariable);
  const query = [...inlineQuery, ...Object.entries(params)].map(([key, value]) => ({ key, value: draft.template(String(value), item) }));
  const request = { method, header: Object.entries(headers).map(([key, value]) => ({ key, value: draft.template(String(value), item) })),
    url: buildUrl(draft.template(bare, item, PATH_PLACEHOLDER), query, baseVariable) };
  if (hasBody) {
    const body = bodyValue(step.body, draft, item);
    // The suite runner sends a string body as it stands and labels it JSON.
    request.body = kind === 'form'
      ? { mode: 'urlencoded', urlencoded: Object.entries(body).map(([key, value]) => ({ key, value: String(value) })) }
      : { mode: 'raw', raw: typeof body === 'string' ? body : JSON.stringify(body, null, 2), options: { raw: { language: 'json' } } };
  }

  const tests = testScript(step.expect, item.losses, step.assertion_provenance), captures = captureLines(step.capture, item.losses);
  // The importer reads a request's test event as one script, with its own size
  // cap, so the whole of it is checked once more before any of it is written.
  // A capture statement is named by the importer, not translated, so here only
  // the assertions it reads are compared.
  if (tests.lines.length && !readsAs([...tests.lines, ...captures.lines], tests.reading)) {
    item.losses.push({ what: 'assertions', reason: 'together they exceed what the importer reads from one script; none were written' });
    tests.leftOut += tests.writtenIndexes.length; tests.writtenIndexes = []; tests.lines = [];
  }
  const exec = [...tests.lines, ...captures.lines];
  item.assertions = { written: tests.writtenIndexes.length, leftOut: tests.leftOut };
  item.captures = captures.lines.length;
  item.inferred = tests.writtenIndexes.filter(index => step.assertion_provenance?.[index] === 'inferred').length;
  item.observed = tests.writtenIndexes.filter(index => step.assertion_provenance?.[index] === 'observed').length;

  for (const key of Object.keys(step)) if (step[key] !== undefined && !STEP_CARRIED.has(key))
    item.losses.push({ what: `step option '${label(key)}'`, reason: STEP_LOSSES[key] ?? 'it is an option of the suite runner; Collection v2.1 has no field for it' });
  // Notes an earlier import left on the step. A setup note names a script that
  // was never translated. A capture note names a stored value: it is a loss
  // only when this export did not write that capture.
  const notes = (Array.isArray(step.prerequisites) ? step.prerequisites : []).filter(object);
  const setup = notes.filter(entry => /setup/.test(entry.kind ?? '')).length;
  const uncaptured = notes.filter(entry => /capture/.test(entry.kind ?? '') && !captures.written.has(entry.variable)).length;
  if (setup || uncaptured) item.losses.push({ what: 'recorded prerequisites', reason: [
    ...(setup ? [`${setup} setup note(s) from an earlier import name scripts that were never translated`] : []),
    ...(uncaptured ? [`${uncaptured} capture note(s) from an earlier import name a stored value this step does not capture in a form that could be written`] : []),
  ].join('; ') + '; they are not written' });
  if (item.literalBraces && !unchecked) item.losses.push({ what: 'literal double braces', reason: 'the suite runner sends {{text}} as written; Postman reads it as a variable reference' });

  // A step's own reference wins. Otherwise the step runs under its stack
  // environment's reference; an absolute URL with no named stack is routed by
  // origin at run time, which needs base URLs, so nothing is assumed for it.
  const resolved = typeof step.auth === 'string' ? { reference: step.auth }
    : /^https?:\/\//i.test(bare) && own === undefined ? {} : authFor({ stack: own ?? shared, environment: step.environment ?? suite.environment });
  if (resolved.missing !== undefined) item.losses.push({ what: 'authentication', reason: `stack '${label(resolved.missing)}' is not configured in this project; no credential reference was read for it` });
  return { ...item, status: item.losses.length ? 'partial' : 'written', request,
    ...(exec.length ? { event: [{ listen: 'test', script: { type: 'text/javascript', exec } }] } : {}),
    ...(resolved.reference !== undefined ? { reference: resolved.reference } : {}), ...(resolved.bare ? { bare: true } : {}), ...(unchecked ? { unchecked: true } : {}),
    ...(underSuiteBase ? { underSuiteBase } : {}) };
}

// Where each request without a check goes among the steps: before the first
// step that follows it in the collection, as the import recorded the order.
// The steps keep the suite's own order, which is the order they run in. With
// no recorded order the steps come first.
function inCollectionOrder(steps, extra, order) {
  const idOf = step => typeof step?.id === 'string' ? step.id : null, stepIds = new Set(steps.map(idOf));
  // Where an id is in both, the step wins.
  const fresh = extra.filter(entry => !stepIds.has(idOf(entry)));
  const sequence = steps.map(step => ({ step, unchecked: false }));
  if (!Array.isArray(order)) return [...sequence, ...fresh.map(step => ({ step, unchecked: true }))];
  const position = new Map(order.map((id, index) => [id, index])), at = step => position.get(idOf(step)) ?? Infinity;
  const before = new Map(), tail = [];
  for (const entry of [...fresh].sort((a, b) => at(a) - at(b))) {
    const next = steps.find(step => position.has(idOf(step)) && position.get(idOf(step)) > at(entry));
    if (next) before.set(next, [...(before.get(next) ?? []), entry]); else tail.push(entry);
  }
  return [...sequence.flatMap(placed => [...(before.get(placed.step) ?? []).map(step => ({ step, unchecked: true })), placed]), ...tail.map(step => ({ step, unchecked: true }))];
}

// --- assembly ----------------------------------------------------------------

/** Folders are rebuilt in document order: a folder is reused only while it is
 *  the last entry at its level, so the collection runs in the suite's order
 *  even when a suite returns to an earlier folder name. */
function place(tree, names, entry) {
  let level = tree, folders = 0;
  for (const name of names.slice(0, -1)) {
    let folder = level.at(-1);
    if (!folder || !Array.isArray(folder.item) || folder.name !== name) { folder = { name, item: [] }; level.push(folder); folders++; }
    level = folder.item;
  }
  level.push(entry);
  return folders;
}

function assemble({ name, description, source, entries, collectionLosses, draft, base = { name: BASE_VARIABLE, basis: 'default' }, environment = {} }) {
  const written = entries.filter(entry => entry.status !== 'left-out');
  const blocks = new Map();
  const made = reference => { if (!blocks.has(reference)) blocks.set(reference, authBlock(reference)); return blocks.get(reference); };
  const use = block => { for (const variable of block.variables) draft.credentialVariables.add(variable); return block.block; };
  // Which reference the collection's own auth block names.
  //   1. The reference of the stack environment the suite runs against, when
  //      the suite names its stack or a written request runs under that
  //      reference. An import reads an environment's reference from the
  //      collection's block, so this is what lets a second import leave the
  //      environments as the first one wrote them, however many credentials
  //      the requests use.
  //   2. Otherwise the one reference every written request uses.
  //   3. Otherwise none: each request states its own.
  const references = written.map(entry => entry.reference), usable = reference => reference !== undefined && reference !== 'none';
  let collectionReference, basis = 'none';
  if (usable(environment.reference) && (environment.named || references.includes(environment.reference))) {
    if (made(environment.reference).block) { collectionReference = environment.reference; basis = 'stack-environment'; }
    else if (!references.includes(environment.reference)) collectionLosses.push({ what: 'collection authentication',
      reason: `the stack environment's credential reference has no auth block form, so the collection carries none for it: ${made(environment.reference).reason}` });
  }
  if (basis === 'none' && written.length > 0 && usable(references[0]) && references.every(reference => reference === references[0]) && made(references[0]).block) {
    collectionReference = references[0]; basis = 'every-request';
  }
  const collectionAuth = collectionReference === undefined ? undefined : use(made(collectionReference));
  const tree = [];
  let folders = 0, ownBlocks = 0;
  for (const entry of written) {
    let block;
    if (entry.reference === undefined || entry.reference !== collectionReference) {
      if (entry.reference !== undefined) {
        const own = made(entry.reference);
        if (own.reason) { entry.losses.push({ what: 'authentication', reason: own.reason }); entry.status = 'partial'; }
        else block = use(own);
      }
      // Under a collection block, a request with no block of its own would be
      // sent with the collection's credential. A request that does not run
      // under that reference therefore says so, and when its own reference
      // could not be read at all the report names it.
      if (!block && collectionAuth) {
        block = { type: 'noauth' };
        if (entry.reference === undefined && !entry.bare) {
          // A stack that is not configured was already named on the step.
          const said = entry.losses.find(loss => loss.what === 'authentication'), written = 'it is written with no authentication so that it does not take the collection\'s';
          if (said) said.reason = `${said.reason}; ${written}`;
          else entry.losses.push({ what: 'authentication', reason: `no credential reference could be read for this request; ${written}` });
          entry.status = 'partial';
        }
      }
    }
    if (block) ownBlocks++;
    folders += place(tree, entry.names, { name: entry.names.at(-1),
      ...(entry.event ? { event: entry.event } : {}),
      request: { ...entry.request, ...(block ? { auth: block } : {}) }, response: [] });
  }
  if (base.refused) collectionLosses.push({ what: 'recorded base URL variable name', reason: `${base.reason}; {{${BASE_VARIABLE}}} is used instead` });
  const variables = [...draft.variables].sort(([a], [b]) => (b === base.name) - (a === base.name));
  const collection = {
    info: { name, ...(description ? { description } : {}), schema: POSTMAN_COLLECTION_SCHEMA },
    item: tree,
    ...(collectionAuth ? { auth: collectionAuth } : {}),
    ...(variables.length ? { variable: variables.map(([key, { type, description: note }]) => ({ key, value: '', ...(type ? { type } : {}), ...(note ? { description: note } : {}) })) } : {}),
  };
  const inferred = written.reduce((sum, entry) => sum + (entry.inferred ?? 0), 0);
  if (inferred) collectionLosses.push({ what: 'assertion provenance', reason: `${inferred} assertion(s) inferred from saved examples at import are written as ordinary tests; a collection has no marker for an inferred check` });
  const sum = pick => entries.reduce((total, entry) => total + (pick(entry) ?? 0), 0);
  const observed = written.reduce((total, entry) => total + (entry.observed ?? 0), 0);
  const report = {
    format: POSTMAN_EXPORT_FORMAT, source, collection: name,
    counts: { items: entries.length, written: written.length, partial: written.filter(entry => entry.status === 'partial').length,
      left_out: entries.length - written.length, folders, variables: variables.length,
      assertions_written: sum(entry => entry.status !== 'left-out' ? entry.assertions?.written : 0),
      assertions_left_out: sum(entry => entry.status !== 'left-out' ? entry.assertions?.leftOut : entry.expected),
      captures_written: sum(entry => entry.status !== 'left-out' ? entry.captures : 0),
      ...(entries.some(entry => entry.unchecked) ? { without_a_check: written.filter(entry => entry.unchecked).length } : {}) },
    variables: variables.map(([key]) => key),
    base_url_variable: { name: base.name, basis: base.basis, ...(base.reason ? { reason: base.reason } : {}) },
    credential_variables: [...draft.credentialVariables].sort(),
    // A reference is a scheme and variable names, never a value.
    collection_auth: { reference: collectionReference === undefined ? null : label(collectionReference), basis, requests_with_own_block: ownBlocks },
    // Not a loss of the check: the label is carried. The day and the run are not.
    ...(observed ? { observed_checks: { written: observed, marker: OBSERVED_TEST_MARKER.trim(), not_carried: ['the day it was observed', 'the run it was observed in'] } } : {}),
    items: entries.map(entry => ({ id: label(entry.id), status: entry.status, ...(entry.unchecked ? { check: 'none' } : {}), losses: entry.losses })),
    collection_losses: collectionLosses,
    withheld_by_design: (source.kind === 'suite' ? SUITE_WITHHELD_BY_DESIGN : WITHHELD_BY_DESIGN).map(entry => ({ ...entry })),
  };
  assertNoSecret(collection);
  return { collection, report, taken: new Set([...draft.named, ...draft.credentialVariables]), underBase: draft.underBase,
    underSuiteBase: written.filter(entry => entry.underSuiteBase).map(entry => entry.id) };
}

// The last lock. Every part above was built from guarded input, so a hit here
// is a defect in this module, and the answer is to write nothing. A URL's `raw`
// repeats its `query` entries as `key=value`, which is a credential SHAPE made
// by concatenation; the entries themselves are scanned, so `raw` is scanned up
// to its query.
function assertNoSecret(collection) {
  const pending = [collection];
  while (pending.length) {
    const node = pending.pop();
    if (typeof node === 'string') {
      if (secretIn(node)) throw Object.assign(new Error('The finished collection contains a credential-shaped value; nothing was written.'), { code: 'EXPORT_SECRET_REFUSED' });
    } else if (node && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) {
        pending.push(key, key === 'raw' && typeof child === 'string' && Array.isArray(node.host) ? child.split('?')[0] : child);
      }
    }
  }
}

const SUITE_HANDLED = new Set(['v', 'name', 'description', 'stack', 'environment', 'upstream', 'on_failure', 'requests', 'finally']);

/**
 * A loaded suite → { collection, report }. `authFor` answers the credential
 * reference of a stack environment from committed files (stackAuthResolver);
 * without it only a step's own `auth` reference is exported. `baseVariable`
 * is what an import recorded as the name of the suite's base URL variable
 * (see baseVariableChoice); without it the variable is `baseUrl`. Its `record`
 * and `baseUrlFor` (stackBaseUrlResolver) decide whether that variable gets a
 * value (see baseValueChoice); `suiteless` only words one reason.
 */
/**
 * `unchecked` is what the CLI read of the import's todo file:
 *   { entries: [complete requests, as the file holds them], order: [item ids in the collection's order] | null,
 *     losses: [{ what, reason }] for the requests of that file that are not written }
 */
export function exportSuiteToPostman(suite, { authFor = () => ({}), baseVariable, unchecked = null, baseUrlFor = null, suiteless = false } = {}) {
  const base = baseVariableChoice(baseVariable);
  const build = hostless => {
    const built = buildSuite(suite, authFor, base, unchecked, hostless);
    // A name a placeholder, a credential variable or another stack's base URL
    // already has would make two different things one Postman variable.
    return base.basis === 'recorded' && base.name !== BASE_VARIABLE && built.taken.has(base.name)
      ? buildSuite(suite, authFor, { name: BASE_VARIABLE, basis: 'default', refused: true,
        reason: `the recorded name '${base.name}' is already the name of another variable of this export: a placeholder, a credential variable or another stack's base URL` }, unchecked, hostless)
      : built;
  };
  // The name the file ended up with is what a value would sit on.
  const variableOf = ({ collection, report }) => collection.variable?.find(entry => entry.key === report.base_url_variable.name);
  const decide = made => baseValueChoice({ name: made.report.base_url_variable.name, stack: suite.stack ?? suite.upstream, suiteless,
    underBase: made.underBase.has(made.report.base_url_variable.name) && variableOf(made) !== undefined, underSuiteBase: made.underSuiteBase,
    shared: mentionedElsewhere(made.collection, made.report.base_url_variable.name), record: baseVariable?.record,
    baseUrlFor: baseUrlFor && (({ stack }) => baseUrlFor({ stack, environment: suite.environment })) });
  let made = build(null), choice = decide(made);
  // Everything holds but for requests the collection gave no host. Built
  // again without them, the host can be written for the requests that have
  // it; they are left out and named, not sent somewhere the collection never
  // said. When that leaves nothing under the variable, the first build stands.
  if (!choice.written && choice.code === 'request-host-unknown') {
    const without = build(new Set(choice.ids)), again = decide(without);
    if (again.written) { made = without; choice = { ...again, requests_left_out: choice.ids.length }; }
  }
  const { collection, report } = made, variable = variableOf(made);
  if (choice.written) {
    variable.value = choice.url;
    // The last lock again, now over the file with the value in it. It has
    // already passed without, so an objection is to the value: the value goes,
    // and the export does not.
    try { assertNoSecret(collection); }
    catch {
      variable.value = '';
      choice = { written: false, code: 'url-not-written', stack: choice.stack, environment: choice.environment,
        reason: `the base URL of environment '${choice.environment}' of stack '${choice.stack}' is not one this rule writes: it has the shape of a credential` };
    }
  }
  const { url: _never, ids: _named, ...value } = choice;
  report.base_url_variable.value = value;
  return { collection, report };
}

function buildSuite(suite, authFor, base, unchecked, hostless = null) {
  const draft = new Draft(), collectionLosses = [...(unchecked?.losses ?? []).map(loss => ({ ...loss }))];
  const entries = inCollectionOrder(suite.requests, unchecked?.entries ?? [], unchecked?.order).map(({ step, unchecked: fromTodo }, index) => {
    const entry = suiteStep(step, index, suite, draft, authFor, base.name, { unchecked: fromTodo, hostless });
    return entry.status === 'left-out' ? { ...entry, expected: Array.isArray(step.expect) ? step.expect.length : 0 } : entry;
  });
  // Cleanup steps run whatever happened before them. A collection has no such
  // phase, and writing them as ordinary requests would change when they run.
  for (const [index, step] of (suite.finally ?? []).entries())
    entries.push({ id: `finally/${typeof step.id === 'string' && step.id ? step.id : index + 1}`, status: 'left-out', expected: Array.isArray(step.expect) ? step.expect.length : 0,
      losses: [{ what: 'request', reason: 'it is a cleanup step of the suite\'s finally phase, which runs after a failure too; a collection has no such phase' }] });
  if (suite.on_failure === 'stop') collectionLosses.push({ what: 'on_failure: stop', reason: 'stopping at the first failing step is a choice of the collection runner, not of the collection' });
  for (const key of Object.keys(suite)) if (suite[key] !== undefined && !SUITE_HANDLED.has(key))
    collectionLosses.push({ what: `suite option '${label(key)}'`, reason: 'it is an option of the suite runner; Collection v2.1 has no field for it' });
  const description = typeof suite.description === 'string' && suite.description && !secretIn(suite.description) ? suite.description : undefined;
  // The stack environment the suite runs against: the one it names, else the
  // project's default. `named` says the suite itself names the stack.
  const stack = suite.stack ?? suite.upstream;
  const environment = { ...authFor({ stack, environment: suite.environment }), named: stack !== undefined };
  return assemble({ name: String(suite.name), description, source: { kind: 'suite', name: String(suite.name) }, entries, collectionLosses, draft, base, environment });
}

// --- saved requests ----------------------------------------------------------
// A saved request is already value-free: every position is an {"$input"} bound
// to a typed declaration, or an {"$enum"} the contract declares. An input is a
// variable; an enum is the one literal a committed file may hold.

const INPUT_TYPES = { string: 'string', number: 'number', integer: 'number', boolean: 'boolean' };
const RAW = Symbol('raw');
// JSON with holes: a string input sits inside quotes, any other typed input is
// written bare, so the body is valid JSON once Postman substitutes the values.
function templateJson(value, indent = '') {
  if (value?.[RAW] !== undefined) return value[RAW];
  const inner = `${indent}  `, wrap = (open, parts, close) => parts.length ? `${open}\n${parts.map(part => inner + part).join(',\n')}\n${indent}${close}` : open + close;
  if (Array.isArray(value)) return wrap('[', value.map(child => templateJson(child, inner)), ']');
  if (object(value)) return wrap('{', Object.entries(value).map(([key, child]) => `${JSON.stringify(key)}: ${templateJson(child, inner)}`), '}');
  return JSON.stringify(value);
}

function savedRequestItem(document, draft) {
  const names = [...(document.folder ? document.folder.split('/') : []), document.name];
  const item = { id: names.join('/'), names, status: 'written', losses: [] };
  const { request } = document, bindings = request.bindings ?? {}, inputs = document.inputs ?? {};
  const variable = name => {
    const declared = inputs[name] ?? {};
    draft.declare(name, { type: INPUT_TYPES[declared.type] ?? 'any', description: [`${declared.type} input`,
      ...(declared.sensitive || declared.source ? ['sensitive: keep its value out of shared files'] : []),
      ...(declared.source?.env ? [`the saved request reads it from the environment variable ${declared.source.env}`] : [])].join('; ') });
    return `{{${name}}}`;
  };
  const isInput = binding => object(binding) && Object.hasOwn(binding, '$input'), isEnum = binding => object(binding) && Object.hasOwn(binding, '$enum');
  const text = binding => isInput(binding) ? variable(binding.$input) : String(binding.$enum);
  const pairs = map => Object.entries(map ?? {}).map(([key, binding]) => ({ key, value: text(binding) }));
  const path = request.path.replace(/\{([^{}]+)\}/g, (_, field) => isInput(bindings.path?.[field]) ? variable(bindings.path[field].$input) : encodeURIComponent(String(bindings.path?.[field]?.$enum)));
  draft.declareBase(BASE_VARIABLE);
  const built = { method: request.method, header: pairs(bindings.headers), url: buildUrl(path, pairs(bindings.query), BASE_VARIABLE) };
  if (bindings.body !== undefined && request.body_type === 'form') {
    if (!object(bindings.body) || Object.values(bindings.body).some(binding => !isInput(binding) && !isEnum(binding)))
      return { ...item, status: 'left-out', losses: [{ what: 'request', reason: 'its form body binds a nested field, which a urlencoded body cannot carry' }] };
    built.body = { mode: 'urlencoded', urlencoded: pairs(bindings.body) };
  } else if (bindings.body !== undefined) {
    const shape = binding => isInput(binding) ? (inputs[binding.$input]?.type === 'string' ? variable(binding.$input) : { [RAW]: variable(binding.$input) })
      : isEnum(binding) ? binding.$enum : Array.isArray(binding) ? binding.map(shape)
      : Object.fromEntries(Object.entries(binding).map(([key, child]) => [key, shape(child)]));
    built.body = { mode: 'raw', raw: templateJson(shape(bindings.body)), options: { raw: { language: 'json' } } };
  }
  return { ...item, request: built, ...(document.credentials?.[0] !== undefined ? { reference: document.credentials[0] } : {}) };
}

/**
 * The validated saved-request documents of one stack → { collection, report }.
 * `unreadable` is listSavedRequests' own account of files it could not offer.
 */
export function exportSavedRequestsToPostman(documents, { stack, unreadable = {} } = {}) {
  const draft = new Draft(), collectionLosses = [];
  const entries = documents.map(document => savedRequestItem(document, draft));
  const skipped = (unreadable.issues?.length ?? 0) + (unreadable.issues_omitted ?? 0);
  if (skipped) collectionLosses.push({ what: 'saved request files', reason: `${skipped} file(s) could not be read as saved requests (${[...new Set((unreadable.issues ?? []).map(issue => label(issue.code)))].join(', ')}); they are not in the collection` });
  if (unreadable.omitted || unreadable.scan_omitted) collectionLosses.push({ what: 'saved request files', reason: 'the listing reached its file limit before every saved request was read; the rest are not in the collection' });
  const { collection, report } = assemble({ name: `${stack} saved requests`, source: { kind: 'saved-requests', stack }, entries, collectionLosses, draft });
  return { collection, report };
}

export const serializePostmanCollection = collection => `${JSON.stringify(collection, null, 2)}\n`;

/** The human-readable report: counts first, then every item with what it lost.
 *  Plain lines, because it is read in a terminal and by agents. */
export function renderPostmanExportReport(report) {
  const c = report.counts, line = text => String(text).replace(/[\r\n]+/g, ' ');
  const base = report.base_url_variable, auth = report.collection_auth, own = auth.requests_with_own_block;
  const ownBlocks = own ? ` ${own} request(s) carry an auth block of their own.` : '';
  return [
    `export report: ${line(report.collection)} to Postman Collection v2.1`,
    '',
    `${c.items} items: ${c.written} written (${c.partial} with named losses), ${c.left_out} left out.${c.without_a_check ? ` ${c.without_a_check} of those written have no check: they come from the import's todo file and are written with no test.` : ''}`,
    `Assertions: ${c.assertions_written} written as tests, ${c.assertions_left_out} left out. Captures written: ${c.captures_written}. Folders: ${c.folders}.`,
    `Variables written with no value, to set in Postman: ${report.variables.filter(name => !(base.value?.written && name === base.name)).join(', ') || 'none'}.`,
    `Base URL variable: {{${line(base.name)}}}${base.basis === 'recorded' ? ', the name the import recorded for this suite' : base.reason ? `, because ${line(base.reason)}` : ''}.`,
    ...(!base.value ? [] : base.value.written
      ? [`Its value is written: the base URL of environment '${line(base.value.environment)}' of stack '${line(base.value.stack)}', which the imported collection itself held and the stack still holds. A Postman environment that defines {{${line(base.name)}}} overrides it.`]
      : [`No value is written for it: ${line(base.value.reason)}.`]),
    auth.basis === 'stack-environment' ? `Collection auth block: ${line(auth.reference)}, the credential reference of the stack environment this suite runs against.${ownBlocks}`
      : auth.basis === 'every-request' ? `Collection auth block: ${line(auth.reference)}, the one reference every written request uses.`
      : `Collection auth block: none.${ownBlocks}`,
    ...(report.observed_checks ? [`Observed checks: ${report.observed_checks.written} written as tests whose names begin "${line(report.observed_checks.marker)}", so an import reads them back as observed. The day and the run they were observed on are not carried.`] : []),
    ...(report.credential_variables.length ? [`Credential variables referenced but not declared (set them in a Postman environment or vault): ${report.credential_variables.join(', ')}.`] : []),
    '',
    ...report.items.flatMap(item => [`  ${item.status.padEnd(9)} ${line(item.id)}`, ...item.losses.map(loss => `            ${line(loss.what)}: ${line(loss.reason)}`)]),
    ...(report.collection_losses.length ? ['', ...report.collection_losses.map(loss => `Not written: ${line(loss.what)}: ${line(loss.reason)}`)] : []),
    '',
    ...report.withheld_by_design.map(entry => `Never in a collection: ${entry.what} (${entry.reason}).`),
  ].join('\n');
}
