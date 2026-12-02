// Imported requests that have no check -> saved requests a person can send.
//
// A suite step must carry a check, so a Postman request with no test goes to
// the todo sidecar, and nothing can send an entry of that file. A saved
// request is the form this product already has for a request that is sent and
// looked at. This module turns each COMPLETE sidecar entry (the importer's
// own fact: it lacks a check or the value of a variable, and nothing else)
// into one saved-request document, with the values the collection gave it in
// a private file beside the environment's other private files.
//
// The rules, each pinned by a test through the command:
//   - The document is built from what the sidecar entry holds and from
//     nothing else, so importing an exported file arrives at the same bytes.
//   - Every value is an input. The document holds no value; the values file
//     is private and never holds a secret-shaped value or the value of a
//     credential-named field.
//   - A request is written only when the URL the collection wrote is the
//     bound environment's base URL joined with the saved path, and only
//     under that environment's one credential reference.
//   - Nothing here validates a document. The caller hands in the product's
//     own validators, and a refusal is the reason the request stays where it
//     was. No rule of the saved-request format is restated to be relaxed.
//   - Import deletes nothing and overwrites nothing a person changed.
//
// Pure functions. The CLI reads the files, asks Git and writes.
import { createHash } from "node:crypto";
import { secretIn, redactMetadataSecrets } from "./verdicts.mjs";
import { credentialNamed, referenceVariables } from "./local-variables.mjs";
import { inputTypeMatches } from "./saved-request-inputs.mjs";
import { CLI_NAME } from "./brand.mjs";
import { LAYOUT } from "./layout.mjs";

export const REQUEST_VALUES_DIRECTORY = "local/requests";
export const REQUEST_VALUES_SUFFIX = ".inputs.json";
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const label = (text) => String(redactMetadataSecrets(String(text))).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 120);
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedKeys = (value) => Object.keys(value).sort(byName);
/** The bytes of a values file, or of any small map written by this module: sorted keys, two spaces. */
export const stableJson = (value) => `${JSON.stringify(value, (key, child) => object(child) ? Object.fromEntries(sortedKeys(child).map((k) => [k, child[k]])) : child, 2)}\n`;
/** The bytes `saveSavedRequest` writes for a document. */
export const documentBytes = (document) => `${JSON.stringify(document, null, 2)}\n`;
export const documentDigest = (document) => sha256(documentBytes(document));

// Why a complete request is not written as a saved request.
export const NOT_SAVED = Object.freeze({
  noEnvironment: "IMPORT_REQUEST_NO_ENVIRONMENT",
  referenceMismatch: "IMPORT_REQUEST_REFERENCE_MISMATCH",
  noAuthBesideReference: "IMPORT_REQUEST_NO_AUTH_BESIDE_REFERENCE",
  otherOrigin: "IMPORT_REQUEST_OTHER_ORIGIN",
  outsideBasePath: "IMPORT_REQUEST_OUTSIDE_BASE_PATH",
  hostUnknown: "IMPORT_REQUEST_HOST_UNKNOWN",
  pathNotReproducible: "IMPORT_REQUEST_PATH_NOT_REPRODUCIBLE",
  listingLimit: "IMPORT_REQUEST_LISTING_LIMIT",
  referenceTaken: "IMPORT_REQUEST_REFERENCE_TAKEN",
  kept: "IMPORT_REQUEST_KEPT",
});
// One sentence per code, for a person. No sentence repeats a value.
const SENTENCE = Object.freeze({
  IMPORT_REQUEST_BODY_UNSUPPORTED: "its body is not JSON the importer converts (form data, urlencoded, raw text or a bare JSON string)",
  IMPORT_REQUEST_AUTH_UNSUPPORTED: "its authentication is a kind the importer does not convert",
  IMPORT_REQUEST_CREDENTIAL_HEADER: "it carries a credential header that no single credential reference covers",
  IMPORT_REQUEST_SECRET_SHAPED: "a name or value in it has the shape of a credential, and was left out",
  IMPORT_REQUEST_DUPLICATE_FIELD: "it repeats a header or query name",
  IMPORT_REQUEST_URL_UNSUPPORTED: "its URL is not one the importer can read as a host and a path",
  IMPORT_REQUEST_HOST_VARIABLE: "its host comes from a variable that is not this stack's base URL",
  IMPORT_REQUEST_OTHER_HOST: "it names a host of its own where the stack takes its base URL from a variable",
  IMPORT_REQUEST_SOURCE_UNSUPPORTED: "it sits deeper in the collection than the importer reads",
  IMPORT_REQUEST_NO_ENVIRONMENT: "no environment was named for it to be sent to",
  IMPORT_REQUEST_REFERENCE_MISMATCH: "it names a credential reference other than the environment's; an environment holds one reference",
  IMPORT_REQUEST_NO_AUTH_BESIDE_REFERENCE: "it is marked as sending no credential, and the environment holds a reference; an environment holds one reference",
  IMPORT_REQUEST_OTHER_ORIGIN: "it goes to a host other than the environment's base URL",
  IMPORT_REQUEST_OUTSIDE_BASE_PATH: "its URL is not under the environment's base URL",
  IMPORT_REQUEST_HOST_UNKNOWN: "nothing ties the start of its URL to the environment's base URL",
  IMPORT_REQUEST_PATH_NOT_REPRODUCIBLE: "a part of its path would not be sent as the collection wrote it",
  IMPORT_REQUEST_LISTING_LIMIT: "the saved-request listing reads at most 500 files, and it is full",
  IMPORT_REQUEST_REFERENCE_TAKEN: "another request of this import already has its reference",
  IMPORT_REQUEST_KEPT: "a saved request that this import did not write, or that was changed since, is at its reference",
  SAVED_REQUEST_LIMIT: "it needs more than 100 inputs or more than 128 KiB, which a saved request does not hold",
  SAVED_HEADER_REFUSED: "it sets a transport header a saved request does not carry",
  SAVED_REQUEST_FIELD: "a field name in it is not one a saved request can bind",
  SAVED_REQUEST_METHOD: "its method is not one a saved request sends",
  SAVED_REQUEST_PATH: "its path is not one a saved request can hold",
  SAVED_OPERATION_NOT_DECLARED: "the stack's contract does not declare this method and path",
  SAVED_BINDING_TYPE: "the stack's contract declares another type for one of its parameters; an imported path, query or header value is a string",
  SAVED_REQUEST_IDENTITY_EXISTS: "it was renamed since the import that wrote it",
  SAVED_REQUEST_IDENTITY_MISMATCH: "the saved request at its reference was written for another stack, and an edit keeps a saved request's identity",
  SAVED_CREDENTIAL_BINDING: "a header or query name in it is a credential, which belongs in the environment's reference",
  SAVED_CREDENTIAL_SCOPE_MISMATCH: "its credential reference differs from the environment's",
  SAVED_SECRET_LITERAL: "a name in it has the shape of a credential",
});
export const reasonSentence = (code) => SENTENCE[code] ?? "the saved-request format refused it";

// --- names -----------------------------------------------------------------------

/** One part of a reference, made to fit the saved-request name rule. */
function fitPart(part) {
  const original = String(part);
  let text = original.replace(/[^A-Za-z0-9_-]+/g, "-");
  if (!/^[A-Za-z0-9]/.test(text)) text = `x${text}`;
  if (text.length > 64) text = `${text.slice(0, 53)}-${sha256(original).slice(0, 10)}`;
  if (secretIn(text)) text = `item-${sha256(original).slice(0, 10)}`;
  return text;
}
/** `<suite>/<folders...>/<request>` for one item id; `taken` holds the references already given out. */
export function savedRequestReference(suite, itemId, taken = new Set()) {
  const parts = String(itemId).split("/");
  let name = fitPart(parts.pop());
  let folders = [suite, ...parts].map(fitPart);
  // The format holds six folders; the rest are joined into the sixth.
  if (folders.length > 6) folders = [...folders.slice(0, 5), fitPart(folders.slice(5).join("-"))];
  const folder = folders.join("/");
  if (taken.has(`${folder}/${name}`.toLowerCase())) name = `${name.slice(0, 55)}-${sha256(String(itemId)).slice(0, 8)}`;
  const reference = `${folder}/${name}`;
  return { folder, name, reference, free: !taken.has(reference.toLowerCase()) };
}
/** A stable identity: the same stack, suite and item always give the same id. */
export function savedRequestId(stack, suite, itemId) {
  const hex = sha256(`sannr-import-saved-request\n${stack}\n${suite}\n${itemId}`);
  return `req-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
/** Where a saved request's values file sits, relative to the project. */
export const valuesFilePath = (stack, reference) => `${LAYOUT.collection}/${stack}/${REQUEST_VALUES_DIRECTORY}/${reference}${REQUEST_VALUES_SUFFIX}`;

// --- values and variables ---------------------------------------------------------
//
// The sidecar spells a name the environment or the collection supplies as
// `{name}`, the way a suite step does, and a name nothing supplies as
// `{{name}}`, the way the collection wrote it. Both are a variable here.
const UNRESOLVED = /\{\{\s*([^{}]+?)\s*\}\}/u, SUPPLIED = /(?<!\{)\{([A-Za-z_$][\w.$\[\]-]*)\}(?!\})/u;
function variableOf(text) {
  const unresolved = /^\{\{\s*([^{}]+?)\s*\}\}$/u.exec(text);
  if (unresolved) return unresolved[1];
  return /^\{([A-Za-z_$][\w.$\[\]-]*)\}$/u.exec(text)?.[1] ?? null;
}
const hasVariable = (text) => UNRESOLVED.test(text) || SUPPLIED.test(text);
function holdsVariable(value, depth = 0) {
  if (depth > 40) return true;
  if (typeof value === "string") return hasVariable(value);
  if (Array.isArray(value)) return value.some((item) => holdsVariable(item, depth + 1));
  if (object(value)) return Object.entries(value).some(([key, child]) => hasVariable(key) || holdsVariable(child, depth + 1));
  return false;
}
function holdsCredential(value, depth = 0) {
  if (depth > 40) return true;
  if (typeof value === "string") return Boolean(secretIn(value));
  if (Array.isArray(value)) return value.some((item) => holdsCredential(item, depth + 1));
  if (object(value)) return Object.entries(value).some(([key, child]) => credentialNamed(key) || holdsCredential(child, depth + 1));
  return false;
}
const FIELD = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/, RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const fieldName = (key) => FIELD.test(key) && !RESERVED.has(key);
const plainScalar = (value) => value === null || typeof value === "number" || typeof value === "boolean" || (typeof value === "string" && !hasVariable(value) && !secretIn(value));
const typeOf = (value) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" ? (Number.isSafeInteger(value) ? "integer" : "number") : typeof value;

/** The inputs of one request as they are declared, with the values known for them. */
class Inputs {
  constructor(plainValues) { this.declared = {}; this.values = {}; this.variables = new Map(); this.plain = plainValues; this.problem = null; }
  claim(wanted, identity) {
    let name = String(wanted).replace(/[^A-Za-z0-9_]/g, "_");
    if (!/^[A-Za-z_]/.test(name)) name = `_${name}`;
    if (name.length > 64 || Object.hasOwn(this.declared, name) || RESERVED.has(name)) name = `${name.slice(0, 53)}_${sha256(JSON.stringify(identity)).slice(0, 10)}`;
    if (Object.hasOwn(this.declared, name)) this.problem = "SAVED_INPUT_NAME";
    return name;
  }
  /** One input per variable per request, wherever the variable appears. */
  variable(variable) {
    if (this.variables.has(variable)) return this.variables.get(variable);
    const name = this.claim(variable, ["variable", variable]), sensitive = credentialNamed(variable);
    this.declared[name] = { type: "string", ...(sensitive ? { sensitive: true } : {}) };
    // A value only when the person asked for plain values to be copied and
    // MIG-2's rule let this one through for the bound environment.
    if (!sensitive && this.plain.has(variable)) this.values[name] = this.plain.get(variable);
    this.variables.set(variable, name);
    return name;
  }
  /** An input named after its field. `value` is undefined for text that mixes in a variable. */
  field(location, parts, { type, value, credential = false }) {
    const name = this.claim([location, ...parts].join("_"), [location, ...parts]);
    const secret = type === "string" && (credential || (typeof value === "string" && Boolean(secretIn(value))));
    this.declared[name] = { type, ...(secret ? { sensitive: true } : {}) };
    if (value !== undefined && !credential && !secret) this.values[name] = value;
    return name;
  }
  /** A string in the path, the query or a header. */
  text(location, key, text) {
    const variable = variableOf(text);
    if (variable !== null) return this.variable(variable);
    return this.field(location, [key], { type: "string", value: hasVariable(text) ? undefined : text, credential: credentialNamed(key) });
  }
}

function bodyBinding(value, inputs, parts, credential) {
  if (typeof value === "string") {
    const variable = variableOf(value);
    if (variable !== null) return { $input: inputs.variable(variable) };
    return { $input: inputs.field("body", parts, { type: "string", value: hasVariable(value) ? undefined : value, credential }) };
  }
  if (Array.isArray(value)) {
    // A list of plain scalars is one value; any other list keeps its shape.
    if (value.length && value.every(plainScalar)) return { $input: inputs.field("body", parts, { type: "array", value: credential ? undefined : value }) };
    return value.map((item, index) => bodyBinding(item, inputs, [...parts, String(index)], credential));
  }
  if (object(value)) {
    // A key the format cannot bind makes the whole object one value. It is
    // written to the values file only when nothing in it is a variable, a
    // credential-named field or a secret-shaped string.
    if (!Object.keys(value).every(fieldName))
      return { $input: inputs.field("body", parts, { type: "object", value: credential || holdsVariable(value) || holdsCredential(value) ? undefined : value }) };
    return Object.fromEntries(sortedKeys(value).map((key) => [key, bodyBinding(value[key], inputs, [...parts, key], credential || credentialNamed(key))]));
  }
  return { $input: inputs.field("body", parts, { type: typeOf(value), value: credential ? undefined : value }) };
}

// --- the path ----------------------------------------------------------------------

const STRUCTURAL = /^[A-Za-z_][A-Za-z0-9._-]{0,127}$/;
const segmentsOf = (path) => String(path).replace(/^\//, "").split("/");
/** A literal segment as the value whose encoding gives the segment back, or null. */
function literalSegment(segment) {
  let decoded;
  try { decoded = decodeURIComponent(segment); } catch { return null; }
  return decoded && decoded !== "." && decoded !== ".." && !/[\x00-\x1f\x7f]/.test(decoded) && encodeURIComponent(decoded) === segment ? decoded : null;
}
/**
 * The route of a bound contract that this request is, if any: same method,
 * same number of segments, every literal equal, and what the engine would send
 * for it equal to what the collection wrote. `routes` come from the caller as
 * `{ method, path, sent }`, `sent` being the engine's own request path.
 */
function contractRoute(routes, method, written) {
  let best = null, tie = false;
  for (const route of routes) {
    if (route.method !== method) continue;
    const sent = segmentsOf(route.sent);
    if (sent.length !== written.length) continue;
    let literals = 0, matches = true;
    for (const [index, segment] of sent.entries()) {
      if (/^\{[^{}]+\}$/.test(segment)) continue;
      if (segment !== written[index]) { matches = false; break; }
      literals++;
    }
    if (!matches) continue;
    if (!best || literals > best.literals) { best = { route, literals, sent }; tie = false; }
    else if (literals === best.literals) tie = true;
  }
  return best && !tie ? best : null;
}

// --- one document -------------------------------------------------------------------

/**
 * One sidecar entry as a saved request for one environment.
 * Returns `{ document, values, without_value }` or `{ refused: code }`.
 *
 *   entry        the sidecar entry, as the import wrote it
 *   fact         the importer's facts for it: origin, opens_with
 *   environment  { name, baseUrl, auth } of the bound environment
 *   host         { variable, origins, openers } of this import
 *   routes       the bound contract's routes, or null when the stack has none
 *   plainValues  Map of variable name -> value the person asked to have copied
 */
export function savedRequestDocument({ entry, fact, suite, stack, environment, host, routes = null, reference, plainValues = new Map() }) {
  const own = typeof entry.auth === "string" ? entry.auth : null, held = environment.auth || null;
  if (own === "none" && held) return { refused: NOT_SAVED.noAuthBesideReference };
  if (own && own !== "none" && own !== held) return { refused: NOT_SAVED.referenceMismatch };
  let base;
  try { base = new URL(environment.baseUrl); } catch { return { refused: NOT_SAVED.noEnvironment }; }
  const basePath = base.pathname.replace(/\/+$/, "");
  let path = String(entry.path ?? "");
  if (fact.origin) {
    if (fact.origin !== base.origin) return { refused: NOT_SAVED.otherOrigin };
    if (path.startsWith(fact.origin)) path = path.slice(fact.origin.length) || "/";
    if (basePath && path !== basePath && !path.startsWith(`${basePath}/`)) return { refused: NOT_SAVED.outsideBasePath };
    path = path.slice(basePath.length) || "/";
  } else {
    // No host spelled out: the URL has to open with the variable that is the
    // environment's base URL. That is the plan's base URL variable; with none
    // in the plan, it is the one variable every request opens with, in a
    // collection that spells out no host at all.
    const baseVariable = host.variable ?? (host.origins.length === 0 && host.openers.length === 1 ? host.openers[0] : null);
    if (baseVariable === null || fact.opens_with !== baseVariable) return { refused: NOT_SAVED.hostUnknown };
  }
  if (!path.startsWith("/")) path = `/${path}`;

  const inputs = new Inputs(plainValues), bindings = { path: {} };
  const written = segmentsOf(`${basePath}${path}`), relative = segmentsOf(path);
  const matched = routes ? contractRoute(routes, entry.method, written) : null;
  // With a contract the path is the contract's, and each of its parameters
  // takes what the collection wrote in that place. Without one, the path is
  // the collection's, and each part that is not a plain name is an input.
  const places = matched ? matched.sent.map((segment, index) => ({ segment: written[index], parameter: /^\{([^{}]+)\}$/.exec(segment)?.[1] ?? null }))
    : relative.map((segment) => ({ segment, parameter: undefined }));
  const out = [];
  for (const [index, { segment, parameter }] of places.entries()) {
    if (parameter === null) continue;                                  // a literal the contract spells out
    if (parameter === undefined && (segment === "" || (STRUCTURAL.test(segment) && !hasVariable(segment)))) { out.push(segment); continue; }
    const variable = variableOf(segment);
    let input;
    if (variable !== null) input = inputs.variable(variable);
    else if (hasVariable(segment)) input = inputs.field("path", [parameter ?? `segment_${index + 1}`], { type: "string" });
    else {
      const value = literalSegment(segment);
      if (value === null) return { refused: NOT_SAVED.pathNotReproducible };
      input = inputs.field("path", [parameter ?? `segment_${index + 1}`], { type: "string", value });
    }
    const key = parameter ?? input;
    bindings.path[key] = { $input: input };
    out.push(`{${key}}`);
  }
  const savedPath = matched ? matched.route.path : `/${out.join("/")}`;

  const params = object(entry.params) ? entry.params : {}, headers = object(entry.headers) ? entry.headers : {};
  if (Object.keys(params).length) bindings.query = Object.fromEntries(sortedKeys(params).map((key) => [key, { $input: inputs.text("query", key, String(params[key])) }]));
  const hasBody = entry.body !== undefined;
  // The engine sends `content-type: application/json` for a JSON body itself,
  // so exactly that header is not repeated as an input. Any other value is.
  const kept = sortedKeys(headers).filter((key) => !(hasBody && key.toLowerCase() === "content-type" && String(headers[key]).trim().toLowerCase() === "application/json"));
  if (kept.length) bindings.headers = Object.fromEntries(kept.map((key) => [key, { $input: inputs.text("headers", key, String(headers[key])) }]));
  if (hasBody) bindings.body = bodyBinding(entry.body, inputs, [], false);
  if (inputs.problem) return { refused: inputs.problem };

  const folder = reference.folder, name = reference.name;
  const document = { kind: "saved-request", origin: "saved-request-document", format_version: 1, id: savedRequestId(stack, suite, entry.id),
    folder, name, stack, environment: environment.name,
    request: { method: entry.method, path: savedPath, ...(hasBody ? { body_type: "json" } : {}), bindings },
    inputs: Object.fromEntries(sortedKeys(inputs.declared).map((key) => [key, inputs.declared[key]])),
    credentials: held ? [held] : [] };
  const without = sortedKeys(inputs.declared).filter((key) => !Object.hasOwn(inputs.values, key));
  return { document, values: inputs.values, without_value: without };
}

// --- the plan -----------------------------------------------------------------------

/**
 * Everything an import would do about requests that have no check, decided
 * before any write.
 *
 *   order, todo, unchecked   from the importer: ids in collection order, the
 *                            sidecar entries, and the facts for each
 *   target                   { stack, environment: { name, baseUrl, auth }, routes } or null when no environment is bound
 *   validate(document)       the product's validators: null, or the refusal code
 *   existing(reference)      { sha256 } of the saved request on disk, or null
 *   valuesFile(reference)    { state: "absent" | "read" | "unreadable", values }
 *   previous                 the last import's `saved_requests` (item id -> { reference, id, sha256 })
 *   identityAt(id)           the reference of a saved request on disk that already has this id, or null
 *   capacity                 how many more files the saved-request listing can hold
 */
export function planSavedRequests({ suite, checked, order, todo, unchecked, target = null, host = { variable: null, origins: [], openers: [] },
  validate = () => null, existing = () => null, valuesFile = () => ({ state: "absent", values: {} }), previous = {}, identityAt = () => null, capacity = 0,
  plainValues = new Map(), privateFiles = "git", noEnvironmentReason = null, unauthenticated = [], referenceHolders = [], observedSteps = new Set() }) {
  const entries = new Map(todo.map((entry) => [entry.id, entry])), taken = new Set();
  const items = [], writes = [], manifest = {};
  let room = capacity;
  for (const id of order.filter((candidate) => entries.has(candidate))) {
    const entry = entries.get(id), fact = unchecked[id] ?? { complete: false, kinds: [], awaited: [], origin: null, opens_with: null, stores: [] };
    const item = { id, outcome: "needs-work", complete: Boolean(fact.complete), reasons: [] };
    if (!fact.complete) { item.reasons = fact.kinds.length ? [...fact.kinds] : ["IMPORT_REQUEST_SOURCE_UNSUPPORTED"]; items.push(item); continue; }
    if (!target) { item.reasons = [NOT_SAVED.noEnvironment]; items.push(item); continue; }
    const reference = savedRequestReference(suite, id, taken);
    if (!reference.free) { item.reasons = [NOT_SAVED.referenceTaken]; items.push(item); continue; }
    const built = savedRequestDocument({ entry, fact, suite, stack: target.stack, environment: target.environment, host, routes: target.routes ?? null, reference, plainValues });
    const refusal = built.refused ?? validate(built.document);
    if (refusal) { item.reasons = [refusal]; items.push(item); continue; }
    const bytes = documentBytes(built.document), digest = sha256(bytes), onDisk = existing(reference.reference), last = previous[id] ?? null;
    // A file this import wrote and nobody changed since may be rewritten;
    // any other file at the reference is somebody's, and stays.
    const action = !onDisk ? "create" : onDisk.sha256 === digest ? "unchanged"
      : last && last.reference === reference.reference && last.sha256 === onDisk.sha256 ? "update" : "kept";
    const file = `${LAYOUT.requests}/${reference.reference}.json`, inputsFile = valuesFilePath(target.stack, reference.reference);
    // An edit keeps a saved request's identity. A file this suite's import
    // wrote for another stack has another id, so it is not overwritten.
    if (action === "update" && last.id !== built.document.id) {
      Object.assign(item, { reasons: ["SAVED_REQUEST_IDENTITY_MISMATCH"], reference: reference.reference, file,
        next: [`${CLI_NAME} saved show ${reference.reference}`, `${CLI_NAME} saved delete ${reference.reference}`] });
      manifest[id] = { reference: last.reference, id: last.id, sha256: last.sha256 };
      taken.add(reference.reference.toLowerCase());
      items.push(item); continue;
    }
    // A person renamed it: the same identity is at another reference. It is
    // theirs to keep there; saving a second file with that id would be refused.
    const moved = action === "create" ? identityAt(built.document.id) : null;
    if (moved && moved !== reference.reference) {
      Object.assign(item, { outcome: "saved", reasons: ["SAVED_REQUEST_IDENTITY_EXISTS"], reference: label(moved), file: `${LAYOUT.requests}/${label(moved)}.json`, action: "kept", renamed_from: reference.reference,
        next: [`${CLI_NAME} saved show ${label(moved)}`, `${CLI_NAME} saved delete ${label(moved)}`] });
      if (last) manifest[id] = { reference: last.reference, id: last.id, sha256: last.sha256 };
      items.push(item); continue;
    }
    if (action === "create" && room <= 0) { item.reasons = [NOT_SAVED.listingLimit]; items.push(item); continue; }
    if (action === "create") room--;
    taken.add(reference.reference.toLowerCase());
    if (action === "kept") {
      // A file an earlier import wrote and a person changed is still this
      // request's saved request: it stays as the person left it, with its
      // values file. A file no import wrote is somebody else's.
      const mine = Boolean(last && last.reference === reference.reference);
      Object.assign(item, { outcome: mine ? "saved" : "needs-work", reasons: [NOT_SAVED.kept], reference: reference.reference, file, action,
        ...(mine ? { inputs_file: inputsFile, inputs_file_action: "none" } : {}),
        next: [`${CLI_NAME} saved show ${reference.reference}`, `${CLI_NAME} saved delete ${reference.reference}`] });
      if (mine) manifest[id] = { reference: last.reference, id: last.id, sha256: last.sha256 };
      items.push(item); continue;
    }
    // The values file: a value already there is never rewritten, a newly
    // declared name that has a value is added, and a name no longer declared
    // is removed, because an undeclared name makes the run refuse.
    const current = valuesFile(reference.reference), declared = new Set(Object.keys(built.document.inputs));
    let values = null, valuesAction = "unreadable";
    if (current.state !== "unreadable") {
      const kept = Object.fromEntries(Object.entries(current.state === "read" ? current.values : {}).filter(([name]) => declared.has(name)));
      values = { ...built.values, ...kept };
      valuesAction = current.state === "absent" ? "create" : stableJson(values) === stableJson(current.values) ? "unchanged" : "update";
    }
    const held = values ?? {};
    const missing = Object.keys(built.document.inputs).filter((name) => !Object.hasOwn(held, name)).sort(byName);
    Object.assign(item, { outcome: "saved", reference: reference.reference, file, action, inputs_file: inputsFile, inputs_file_action: valuesAction,
      inputs: { declared: declared.size, without_value: missing.map(label) }, ...(fact.stores?.length ? { stores: fact.stores.map(label) } : {}) });
    manifest[id] = { reference: reference.reference, id: built.document.id, sha256: digest };
    writes.push({ id, reference: reference.reference, action, document: built.document, values_action: valuesAction, values, inputs_file: inputsFile });
    items.push(item);
  }
  // What the last import wrote and this one no longer plans: the source
  // request is gone, has become a step, or is now refused. Nothing is deleted.
  const planned = new Set([...Object.values(manifest).map((entry) => entry.reference), ...items.filter((item) => item.renamed_from).map((item) => item.renamed_from)]);
  const stepIds = new Set(order.filter((id) => !entries.has(id)));
  const noLonger = [];
  for (const [id, entry] of Object.entries(previous).sort((a, b) => byName(a[0], b[0]))) {
    if (typeof entry?.reference !== "string" || planned.has(entry.reference) || !existing(entry.reference)) continue;
    // A request that became a step because a person accepted an observed
    // check keeps its saved request, still planned and not named as dropped.
    if (observedSteps.has(id)) { manifest[id] = { reference: entry.reference, id: entry.id, sha256: entry.sha256 }; continue; }
    noLonger.push({ reference: label(entry.reference), reason: stepIds.has(id) ? "its request now has a check and is a suite step" : entries.has(id) ? "this import no longer writes its request" : "its request is no longer in the collection",
      next: `${CLI_NAME} saved delete ${label(entry.reference)}` });
    // Remembered, so every later import names it until a person removes it.
    if (!Object.hasOwn(manifest, id)) manifest[id] = { reference: entry.reference, id: entry.id, sha256: entry.sha256, planned: false };
  }
  noLonger.sort((a, b) => byName(a.reference, b.reference));
  const saved = items.filter((item) => item.outcome === "saved");
  const first = saved.find((item) => item.action !== "kept") ?? saved[0] ?? null;
  // A request the collection gave no credential at all runs under the
  // environment's reference, as a saved request and as a step. Postman sends
  // it with none. Nothing about that is changed here; it is said.
  const bare = new Set(unauthenticated), carried = { saved_requests: [], steps: [] };
  if (target?.environment.auth) for (const item of saved) if (bare.has(item.id)) { item.environment_credential = true; carried.saved_requests.push(item.id); }
  if (referenceHolders.length) carried.steps = order.filter((id) => !entries.has(id) && bare.has(id));
  const credential = carried.saved_requests.length || carried.steps.length ? { ...carried, environments: referenceHolders.map(label) } : null;
  const command = first ? (privateFiles === "git" ? `${CLI_NAME} saved run ${first.reference} --inputs-file ${first.inputs_file}` : `${CLI_NAME} saved run ${first.reference} --inputs-stdin < ${first.inputs_file}`) : null;
  return {
    report: { counts: { checked, saved: saved.length, needs_work: items.length - saved.length, complete_unchecked: items.filter((item) => item.complete).length },
      stack: target?.stack ?? null, environment: target?.environment.name ?? null,
      ...(target ? {} : { environment_flags: ["--environment-file", "--environment-name"], ...(noEnvironmentReason ? { reason: noEnvironmentReason } : {}) }),
      items, ...(credential ? { credential_not_in_collection: credential } : {}), ...(noLonger.length ? { no_longer_planned: noLonger } : {}), ...(command ? { command } : {}),
      note: "Sending a saved request is an observation, not a test: no assertion is run." },
    writes, manifest,
  };
}

/** The plan for a person. Names, paths, counts and reasons; never a value. */
export function renderSavedRequestPlan(report, { cli = CLI_NAME, dryRun = false, suite } = {}) {
  const c = report.counts, lines = ["", `Requests: ${c.checked} checked (suite steps), ${c.saved} saved to send, ${c.needs_work} still need work.`];
  if (!c.saved && !c.needs_work) return lines.join("\n");
  const saved = report.items.filter((item) => item.outcome === "saved"), rest = report.items.filter((item) => item.outcome !== "saved");
  if (report.environment === null && c.complete_unchecked) {
    lines.push(`  ${c.complete_unchecked} request(s) are complete and have no check. ${report.reason ?? "No environment was named, so none was written as a saved request."}`,
      `  To write them as saved requests: import again with --environment-file <postman-environment.json> (one per environment), or with --environment-name <name> when the collection spells out its host.`);
  }
  if (saved.length) {
    lines.push(`  Saved requests for stack '${report.stack}', environment '${report.environment}', in ${LAYOUT.requests}/${suite}/; their values in ${LAYOUT.collection}/${report.stack}/${REQUEST_VALUES_DIRECTORY}/ (private, ignored by Git):`);
    const verb = { create: dryRun ? "would be created" : "created", update: dryRun ? "would be updated" : "updated", unchanged: "unchanged" };
    for (const item of saved) {
      if (item.action === "kept") {
        lines.push(`    ${item.reference}: left as it is; it was ${item.renamed_from ? `renamed from ${item.renamed_from}` : "changed"} since the import that wrote it. To read it: ${item.next[0]}. To let the next import write it again: ${item.next[1]}.`);
        continue;
      }
      const inputs = item.inputs.without_value.length ? `; ${item.inputs.without_value.length} of ${item.inputs.declared} input(s) have no value yet: ${item.inputs.without_value.join(", ")}` : item.inputs.declared ? `; ${item.inputs.declared} input(s), each with a value` : "; no inputs";
      const values = item.inputs_file_action === "unreadable" ? "; its values file could not be read and was left alone" : item.inputs_file_action === "update" ? `; its values file ${dryRun ? "would gain or lose" : "gained or lost"} names, and no value in it was rewritten` : "";
      lines.push(`    ${item.reference}: ${verb[item.action]}${inputs}${values}${item.stores ? `; in Postman it stored ${item.stores.join(", ")} for later requests, and a saved request stores nothing` : ""}.`);
    }
  }
  if (rest.length) {
    lines.push(`  Still in ${LAYOUT.suites}/${suite}.todo.json only:`);
    for (const item of rest) {
      lines.push(`    ${label(item.id)}: ${item.reasons.map((code) => `${reasonSentence(code)} (${code})`).join("; ")}.`);
      if (item.next) lines.push(`      It stays as it is at ${item.reference}. To read it: ${item.next[0]}. To let the next import write it again: ${item.next[1]}.`);
    }
  }
  for (const item of report.no_longer_planned ?? []) lines.push(`  ${item.reference} was written by an earlier import and is kept: ${item.reason}. To remove it: ${item.next}`);
  if (report.capture) lines.push(`  ${report.capture.candidates} of the saved request(s) can be captured (${report.capture.reads} read(s), ${report.capture.writes} write(s)): one is sent on your word, and a check is proposed from the shape of what comes back.`,
    `  List them, sending nothing: ${report.capture.command}`);
  const carried = report.credential_not_in_collection;
  if (carried) {
    const where = carried.environments.length === 1 ? `environment '${carried.environments[0]}' holds a credential reference` : `environments ${carried.environments.join(", ")} hold a credential reference`;
    lines.push(`  The collection gives these request(s) no credential, neither an auth block of their own nor an inherited one, and ${where}.`,
      "  They will be sent with that credential, where Postman sends them with none:");
    if (carried.saved_requests.length) lines.push(`    saved request(s): ${carried.saved_requests.map(label).join(", ")}`);
    if (carried.steps.length) lines.push(`    suite step(s): ${carried.steps.map(label).join(", ")}`);
  }
  if (report.command) lines.push(`  Send one: ${report.command}`, `  ${report.note}`);
  return lines.join("\n");
}

// --- readiness -----------------------------------------------------------------------

/**
 * Which of an import's saved requests can be sent from this machine. The CLI
 * hands in, per request, what it read: the document (or the code it was
 * refused with), the values file's content, and which credential names the
 * request's environment has a value for. Names and codes come out; no value.
 *
 *   entries: [{ reference, inputs_file, code, document, values: { state, values }, credentials: Set, environment: Set of process names }]
 */
export function savedRequestReadiness({ stack, entries, kept = [] }) {
  const items = entries.map((entry) => {
    const item = { reference: label(entry.reference), inputs_file: entry.inputs_file };
    if (!entry.document) return { ...item, state: "invalid", code: entry.code ?? "SAVED_REQUEST_UNREADABLE" };
    const declared = entry.document.inputs ?? {}, file = entry.values, held = file.state === "read" ? file.values : {};
    const supplied = (name) => Object.hasOwn(held, name) || (declared[name].source?.env !== undefined && entry.environment.has(declared[name].source.env));
    const missing = Object.keys(declared).filter((name) => !supplied(name)).sort(byName);
    const wrong = Object.keys(declared).filter((name) => Object.hasOwn(held, name) && !inputTypeMatches(declared[name].type, held[name])).sort(byName);
    const undeclared = Object.keys(held).filter((name) => !Object.hasOwn(declared, name)).length;
    const credentials = referenceVariables(entry.document.credentials?.[0] ?? null).filter((name) => !entry.credentials.has(name)).sort(byName);
    const ready = !entry.code && file.state !== "unreadable" && !missing.length && !wrong.length && !undeclared && !credentials.length;
    return { ...item, environment: entry.document.environment, state: ready ? "ready" : entry.code ? "invalid" : "not-ready", ...(entry.code ? { code: entry.code } : {}),
      inputs_file_state: file.state === "read" ? "found" : file.state === "absent" ? "missing" : "unreadable",
      inputs: { declared: Object.keys(declared).length, missing: missing.map(label), wrong_type: wrong.map(label), undeclared },
      ...(credentials.length ? { missing_credentials: credentials } : {}) };
  });
  return { stack, total: items.length, ready: items.filter((item) => item.state === "ready").length, items,
    ...(kept.length ? { no_longer_planned: kept.map(label).sort(byName) } : {}),
    note: "Sending a saved request is an observation, not a test: no assertion is run." };
}

export function renderSavedRequestReadiness(section, { cli = CLI_NAME } = {}) {
  if (!section.total && !section.no_longer_planned?.length) return "";
  const lines = ["", `Saved requests of this import: ${section.ready} of ${section.total} ready to send.`];
  for (const item of section.items) {
    if (item.state === "ready") continue;
    if (!item.inputs) { lines.push(`  ${item.reference}: cannot be read as a saved request (${item.code}).`); continue; }
    const parts = [];
    if (item.code) parts.push(`no longer valid (${item.code})`);
    if (item.inputs_file_state === "unreadable") parts.push("its values file cannot be read");
    if (item.inputs.missing.length) parts.push(`missing input${item.inputs.missing.length === 1 ? "" : "s"} ${item.inputs.missing.join(", ")}`);
    if (item.inputs.wrong_type.length) parts.push(`wrong type for ${item.inputs.wrong_type.join(", ")}`);
    if (item.inputs.undeclared) parts.push(`${item.inputs.undeclared} name(s) in its values file that it does not declare, which a run refuses`);
    if (item.missing_credentials) parts.push(`environment '${item.environment}' has no value for ${item.missing_credentials.join(", ")}`);
    lines.push(`  ${item.reference}: ${parts.join("; ")}.`, ...(item.inputs.missing.length || item.inputs.wrong_type.length || item.inputs.undeclared ? [`    its values: ${item.inputs_file}`] : []));
  }
  const first = section.items.find((item) => item.state === "ready");
  if (first) lines.push(`  send one: ${cli} saved run ${first.reference} --inputs-file ${first.inputs_file}`, `  ${section.note}`);
  for (const reference of section.no_longer_planned ?? []) lines.push(`  ${reference} was written by an earlier import and is no longer part of it. To remove it: ${cli} saved delete ${reference}`);
  return lines.join("\n");
}
