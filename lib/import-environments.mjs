// Postman environment exports -> a stack's environments.
//
// A team on Postman keeps one environment file per deployment. This module
// turns those files into what a stack already has a place for:
//
//   - the base URL and the credential reference go to stack.json (committed);
//   - every other variable goes, BY NAME, into the environment's private local
//     file, the `envFile` the stack already reads;
//   - the names of the variables Postman types plain go on the environment's
//     `localVariables` list in stack.json, which is what lets a {name}
//     placeholder read their lines; a variable typed secret is never listed;
//   - a record of what each file defined goes beside the suite, so the
//     readiness report can be read again without the source files. It holds
//     names, for each environment where its base URL came from (the
//     collection, the environment file or a globals file) with a SHA-256 of
//     that URL, and the ids of the requests whose URL this import could not
//     tie to that base URL; never the URL and never a value.
//
// The rules, each pinned by a test through the command:
//   - No value of any variable reaches a committed file except a base URL, and
//     never one Postman types secret or one shaped like a credential.
//   - Nothing here is printed with a value. A base URL is reported as set,
//     changed or missing; it is read in stack.json.
//   - An environment is never written as non-production on a guess.
//   - An environment the person changed is never overwritten without a flag,
//     and a line the person filled in is never rewritten.
//   - A name a person put on the list stays, one they took off stays off, and
//     a name the export types secret comes off whoever listed it.
//
// Pure functions. The CLI reads the files, asks Git and writes.
import { createHash } from "node:crypto";
import { secretIn, redactMetadataSecrets } from "./verdicts.mjs";
import { parseAuthReference } from "./auth-reference.mjs";
import { LOCAL_VARIABLE_NAME, LOCAL_VARIABLES_KEY, LOCAL_VARIABLES_MAX, WITHHELD, credentialNamed, parseLocalFile, referenceVariables } from "./local-variables.mjs";
import { CLI_NAME, PROSE_PRODUCT_TITLE } from "./brand.mjs";
import { LAYOUT } from "./layout.mjs";

export const ENVIRONMENT_FILE_BYTES = 4 * 1024 * 1024;
export const ENVIRONMENT_FACTS_SUFFIX = ".environment-facts.json";
export const LOCAL_DIRECTORY = "local";
export const LOCAL_IGNORE_RULE = "/stacks/*/local/";
const MAX_VARIABLES = 2000, MAX_FILES = 64, COPY_VALUE_CHARACTERS = 2048;
const MANAGED = ["baseUrl", "auth", "envFile", "production"];
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (code, message, next) => { throw Object.assign(new Error(message), { code, ...(next ? { next } : {}) }); };
const label = (text) => String(redactMetadataSecrets(String(text))).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 120);
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const stable = (value) => JSON.stringify(value, (key, child) => object(child) ? Object.fromEntries(Object.keys(child).sort().map((k) => [k, child[k]])) : child);
/** The private file of one environment, relative to its stack folder (what `envFile` holds). */
export const localFilePath = (environment) => `${LOCAL_DIRECTORY}/${environment}.env`;
const projectPath = (stack, environment) => `${LAYOUT.collection}/${stack}/${localFilePath(environment)}`;
const stackFilePath = (stack) => `${LAYOUT.collection}/${stack}/stack.json`;
/** The edit that lets requests of one environment read a name from its private file. */
const howToList = (stack, environment) => `add the name to "${LOCAL_VARIABLES_KEY}" under environment '${environment}' in ${stackFilePath(stack)}`;
export { referenceVariables };

// --- reading a Postman environment or globals export ----------------------------

/** One export as `{ name, scope, variables, sha256 }`. `file` is only a label. */
export function readPostmanEnvironment(text, { file = "environment file" } = {}) {
  const shown = label(file);
  if (typeof text !== "string" || Buffer.byteLength(text) > ENVIRONMENT_FILE_BYTES)
    fail("IMPORT_ENVIRONMENT_FILE_LIMIT", `${shown} is larger than an environment export this command reads.`);
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { fail("IMPORT_ENVIRONMENT_FILE_INVALID", `${shown} is not JSON.`, "Export the environment from Postman again (Environments, then Export)."); }
  // The Postman API wraps the same object in `environment`.
  const document = object(parsed?.environment) && !Array.isArray(parsed?.values) ? parsed.environment : parsed;
  if (!object(document) || !Array.isArray(document.values))
    fail("IMPORT_ENVIRONMENT_FILE_INVALID", `${shown} is not a Postman environment or globals export: it has no list of values.`,
      "Pass the collection as the first argument and each environment export after --environment-file.");
  if (document.values.length > MAX_VARIABLES)
    fail("IMPORT_ENVIRONMENT_FILE_LIMIT", `${shown} defines more variables than this command reads (${MAX_VARIABLES}).`);
  const seen = new Map(), variables = [];
  let skipped = 0;
  for (const entry of document.values) {
    if (!object(entry) || typeof entry.key !== "string" || !entry.key.trim() || entry.key.length > 256) { skipped++; continue; }
    const key = entry.key.trim(), enabled = entry.enabled !== false;
    // Which of two entries Postman uses is not something to guess from a
    // file, so a repeated name keeps its name and loses its value.
    // Its type is kept only when both entries agree; secret wins over anything.
    const type = typeof entry.type === "string" ? entry.type.slice(0, 32) : null;
    if (seen.has(key)) {
      const first = seen.get(key); first.repeated = true; first.enabled ||= enabled;
      if (type !== first.type) first.type = type === "secret" || first.type === "secret" ? "secret" : null;
      continue;
    }
    const variable = { key, type, enabled,
      value: typeof entry.value === "string" ? entry.value : entry.value === null || entry.value === undefined ? "" : String(entry.value) };
    seen.set(key, variable); variables.push(variable);
  }
  const fallback = String(file).split(/[\\/]/).pop().replace(/(\.postman_(?:environment|globals))?\.json$/i, "") || "environment";
  return { name: typeof document.name === "string" && document.name.trim() ? document.name.trim().slice(0, 200) : fallback,
    scope: document._postman_variable_scope === "globals" ? "globals" : "environment", variables, skipped, sha256: sha256(text) };
}

/**
 * `--environment-name <name>`: an environment export of that name with no
 * variables. A collection that spells out its host has no environment export
 * to pass, and this is how such an import still says which environment its
 * requests belong to. It goes through the same plan as a file.
 */
export function namedEnvironment(name) {
  return { name: String(name).trim().slice(0, 200), scope: "environment", variables: [], skipped: 0, named: true, sha256: sha256(`environment-name\n${String(name).trim()}`) };
}

/** A Postman name as a stack environment name, or null when nothing usable is left. */
export function stackEnvironmentName(name) {
  const slug = String(name).normalize("NFKD").toLowerCase().replace(/[^a-z0-9._]+/g, "-").replace(/^[-._]+/, "").slice(0, 64).replace(/[-._]+$/, "");
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug) ? slug : null;
}

// --- the base URL -----------------------------------------------------------------

/** How many requests open their URL with each variable, and how many name a host literally. */
export function leadingVariables(collection) {
  const counts = new Map(), pending = [[collection, 0]];
  let literal = 0, visited = 0;
  while (pending.length) {
    const [node, depth] = pending.pop();
    if (depth > 40 || ++visited > 50000) break;
    if (node?.request && !Array.isArray(node.item)) {
      const url = node.request.url, raw = typeof url === "string" ? url : typeof url?.raw === "string" ? url.raw : "";
      const bare = raw.indexOf("?") < 0 ? raw : raw.slice(0, raw.indexOf("?"));
      const leading = /^\{\{\s*([^}\s]+)\s*\}\}(?=\/|$)/.exec(bare)?.[1];
      if (leading) counts.set(leading, (counts.get(leading) ?? 0) + 1);
      else if (/^\s*https?:\/\//i.test(bare)) literal++;
    }
    for (const child of Array.isArray(node?.item) ? node.item : []) pending.push([child, depth + 1]);
  }
  return { counts, literal };
}

/** The variable that supplies the stack's base URL: the one most requests open
 *  with, among those a supplied environment or globals file defines. */
export function baseUrlVariable(collection, files) {
  const defined = new Set(files.flatMap((file) => file.variables.filter((v) => v.enabled).map((v) => v.key)));
  const { counts } = leadingVariables(collection);
  const candidates = [...counts].filter(([name]) => defined.has(name)).sort((a, b) => b[1] - a[1] || byName(a[0], b[0]));
  return { variable: candidates[0]?.[0] ?? null, others: candidates.slice(1).map(([name]) => name) };
}

const REFERENCE = /\{\{\s*([^{}]+?)\s*\}\}/g;
function expand(value, lookup, depth = 0) {
  if (!/\{\{[^{}]+\}\}/.test(value)) return value;
  if (depth >= 5) return null;
  let missing = false;
  const out = value.replace(REFERENCE, (whole, name) => { const found = lookup(name); if (found === null) { missing = true; return whole; } return found; });
  return missing ? null : expand(out, lookup, depth + 1);
}
/** `{ state: "set", url, source }`, or a state and a reason that repeat no value. */
export function environmentBaseUrl(environment, variable, { globals = [], constants = new Map() } = {}) {
  const own = (file) => file.variables.find((v) => v.key === variable && v.enabled);
  // Postman's own order: the environment, then the collection, then globals.
  const holder = own(environment) ? environment : typeof constants.get(variable) === "string" ? null : globals.find(own) ?? null;
  const plain = (name) => {
    const found = [environment, ...globals].map((file) => file.variables.find((v) => v.key === name && v.enabled)).find(Boolean);
    return found && found.type !== "secret" && !found.repeated && found.value !== "" ? found.value : null;
  };
  let text, source;
  if (holder) {
    const entry = own(holder);
    source = holder === environment ? "environment" : "globals";
    if (entry.repeated) return { state: "invalid", source, reason: "the base URL variable is defined more than once in the file" };
    if (entry.type === "secret") return { state: "invalid", source, reason: "the base URL variable is typed secret, so its value is not copied" };
    if (!entry.value.trim()) return { state: "invalid", source, reason: "the base URL variable has no value" };
    text = expand(entry.value.trim(), plain);
    if (text === null) return { state: "invalid", source, reason: "the base URL refers to a variable this environment does not define with a plain value" };
  } else if (typeof constants.get(variable) === "string") { text = constants.get(variable).trim(); source = "collection"; }
  else return { state: "missing", reason: "this environment does not define the base URL variable" };
  let url;
  try { url = new URL(text); } catch { return { state: "invalid", source, reason: "the base URL is not an absolute http or https URL" }; }
  if (!["http:", "https:"].includes(url.protocol)) return { state: "invalid", source, reason: "the base URL is not an absolute http or https URL" };
  if (url.username || url.password || url.search || url.hash) return { state: "invalid", source, reason: "the base URL carries user information, a query or a fragment" };
  if (text.length > 2048 || secretIn(text)) return { state: "invalid", source, reason: "the base URL has the shape of a credential" };
  return { state: "set", source, url: text.replace(/\/+$/, "") };
}

// --- production ---------------------------------------------------------------------
//
// The write refusal on a production environment is the only thing between an
// imported DELETE and a live system, so the reading errs one way: an
// environment is non-production only on a positive sign, and when a host is
// known the sign has to be in the host, because a file named "Staging" that
// points at the live host is the mistake this exists to catch.
const NON_PRODUCTION = new Set(["dev", "develop", "development", "stage", "staging", "stg", "test", "testing", "tst", "qa", "uat",
  "sandbox", "sbx", "preview", "demo", "ci", "local", "localhost", "mock", "integration", "playground"]);
const PRODUCTION = new Set(["prod", "production", "prd", "live"]);
const words = (text) => String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).flatMap((word) => [word, word.replace(/\d+$/, "")]);
function hostSigns(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, ""), labels = host.split(".").filter(Boolean);
  const local = host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0" || /^127\./.test(host)
    || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host);
  const reserved = /(?:^|\.)(?:test|example|invalid|local)$/.test(host) || /(?:^|\.)example\.(?:com|net|org)$/.test(host);
  // The registrable domain is a name somebody bought, not a statement about
  // the deployment: `dev.to` and `acme.dev` are not development hosts.
  const meaningful = /^[\d.]+$/.test(host) || host.includes(":") ? [] : labels.length >= 3 ? labels.slice(0, -2) : labels.length === 1 ? labels : [];
  const found = meaningful.flatMap(words);
  return { non: local || reserved || found.some((word) => NON_PRODUCTION.has(word)), production: found.some((word) => PRODUCTION.has(word)) };
}
/** `{ reading: "production" | "non-production" | "unknown", basis: [...] }`. */
export function productionReading(name, baseUrl) {
  const named = words(name), nameProduction = named.some((word) => PRODUCTION.has(word)), nameNon = named.some((word) => NON_PRODUCTION.has(word));
  let host = null;
  try { host = baseUrl ? hostSigns(new URL(baseUrl).hostname) : null; } catch { host = null; }
  if (nameProduction || host?.production) return { reading: "production", basis: [...(nameProduction ? ["name"] : []), ...(host?.production ? ["host"] : [])] };
  if (host) return host.non ? { reading: "non-production", basis: ["host"] } : { reading: "unknown", basis: [nameNon ? "name-without-host" : "no-sign"] };
  return nameNon ? { reading: "non-production", basis: ["name"] } : { reading: "unknown", basis: ["no-sign"] };
}

// --- the private local file -----------------------------------------------------------

/** May this value be copied into the private file when the person asked for it? */
function copyable(variable, name, reserved) {
  return variable.type === "default" && !variable.repeated && !reserved.has(name) && !credentialNamed(name)
    && variable.value !== "" && variable.value.length <= COPY_VALUE_CHARACTERS && !/[\x00-\x1f\x7f]/.test(variable.value)
    && !variable.value.includes("{{") && !secretIn(variable.value) && variable.value === variable.value.trim()
    && !/^(["']).*\1$/.test(variable.value);
}

// Why a variable the Postman file defines is not put on the list.
const NOT_LISTED = Object.freeze({
  disabled: "disabled in Postman",
  unwritable: "the name cannot be written as NAME=value",
  secret: "typed secret in Postman",
  credential: "reads like a credential, so a request cannot take it from this file as a plain variable",
  untyped: "the Postman file gives it no type, so it is not read as plain",
  repeated: "defined more than once in the Postman file with different types",
  runtime: "a collection variable with no value, which has no type",
  shaped: "typed default in Postman, but its value there has the shape of a credential",
});
const otherType = (type) => `typed '${label(type)}' in Postman, which is not read as plain`;

/**
 * What one environment's Postman variables come to: the credential names, the
 * names import may put on the environment's list (`listable`), every other
 * name with the reason it is not listed (`notes`), and the names the file
 * types secret. Only a variable typed exactly `default` is listable: an
 * export that says nothing about a variable has not said it is plain.
 */
function localNames(environment, { globals, baseVariable, credentials, credentialSources, runtimeNames, copyPlainValues }) {
  const reserved = new Set(credentials), listable = [], notes = [], secret = new Set(), seen = new Set();
  const consider = (variable, origin) => {
    const name = variable.key;
    if (seen.has(name) || name === baseVariable) return;
    seen.add(name);
    if (variable.type === "secret") secret.add(name);
    // The variable an auth block names is listed once, under its reference name.
    if (credentialSources.has(name) || reserved.has(name)) return;
    const reason = !variable.enabled ? NOT_LISTED.disabled
      : !LOCAL_VARIABLE_NAME.test(name) ? NOT_LISTED.unwritable
      : variable.type === "secret" ? NOT_LISTED.secret
      : credentialNamed(name) ? NOT_LISTED.credential
      : origin === "collection" ? NOT_LISTED.runtime
      : variable.type === null ? (variable.repeated ? NOT_LISTED.repeated : NOT_LISTED.untyped)
      : variable.type !== "default" ? otherType(variable.type)
      : secretIn(variable.value) ? NOT_LISTED.shaped : null;
    if (reason) notes.push({ name, reason });
    else listable.push({ name, origin, value: copyPlainValues && copyable(variable, name, reserved) ? variable.value : null });
  };
  for (const variable of environment.variables) consider(variable, "environment");
  for (const file of globals) for (const variable of file.variables) consider(variable, "globals");
  for (const name of runtimeNames) consider({ key: name, enabled: true, type: null, value: "" }, "collection");
  return { reserved, credentials: [...reserved].sort(byName), listable, notes, secret };
}

// --- the list of names a placeholder may read ---------------------------------------------
//
// `localVariables` is managed name by name, not as a field: it is not behind
// the hand-edit digest and --replace-edited does not touch it. The facts file
// remembers which names import put on the list and which of those a person
// took off, and that is how an import tells its own names from a person's.
//   - a newly listable name is added;
//   - a name import added that the export no longer qualifies is removed;
//   - a name the export types secret comes off, whoever listed it;
//   - a name a person added stays; a name a person took off stays off.
// When the environment's envFile is not the file import manages, nothing is
// added; only a secret-typed name is removed.
const nameList = (value) => Array.isArray(value) ? value.filter((name) => typeof name === "string" && LOCAL_VARIABLE_NAME.test(name)) : [];
const REMOVED = Object.freeze({ secret: "typed secret in the Postman file", gone: "the Postman file no longer offers it as a plain variable" });
function planLocalVariables({ entry, existed, prior, offered, managesFile }) {
  const current = nameList(entry?.[LOCAL_VARIABLES_KEY]), has = new Set(current);
  const listable = new Set(offered.listable.map((line) => line.name)), reasons = new Map(offered.notes.map((note) => [note.name, note.reason]));
  const mine = new Set(existed ? nameList(prior?.listed_by_import) : []), takenOff = new Set(existed ? nameList(prior?.taken_off_by_hand) : []);
  const added = [], removed = [], kept = [], declined = [], unmanaged = [];
  for (const name of current) {
    if (offered.secret.has(name)) removed.push({ name, reason: REMOVED.secret });
    else if (managesFile && mine.has(name) && !listable.has(name)) removed.push({ name, reason: reasons.get(name) ?? REMOVED.gone });
    else if (!listable.has(name) && !mine.has(name)) kept.push(name);
  }
  for (const name of listable) {
    if (has.has(name)) continue;
    if (!managesFile) unmanaged.push(name);
    else if (mine.has(name) || takenOff.has(name)) declined.push(name);
    else added.push(name);
  }
  const gone = new Set(removed.map((item) => item.name)), changed = added.length > 0 || removed.length > 0;
  const next = changed ? [...new Set([...current.filter((name) => !gone.has(name)), ...added])].sort(byName) : current;
  const now = new Set(next);
  return { next, changed, added: added.sort(byName), removed, kept: kept.sort(byName), declined: declined.sort(byName), unmanaged: unmanaged.sort(byName),
    facts: { listed_by_import: [...mine, ...added].filter((name) => now.has(name)).sort(byName),
      // What a person took off is remembered whether or not it is listable today.
      taken_off_by_hand: [...new Set([...mine, ...takenOff])].filter((name) => !now.has(name) && !gone.has(name)).sort(byName) } };
}

// --- the private local file -----------------------------------------------------------

/** The file's sections: credential names, a line for each listed name, and the names it cannot serve with the reason. */
function localFileNames(offered, list) {
  const byListable = new Map(offered.listable.map((line) => [line.name, line])), listed = new Set(list.next);
  // Postman's order for the names it defined, then the names a person listed.
  const order = [...offered.listable.map((line) => line.name).filter((name) => listed.has(name)), ...list.next.filter((name) => !byListable.has(name))];
  const lines = order.filter((name) => !offered.reserved.has(name) && !credentialNamed(name)).map((name) => ({ name, value: byListable.get(name)?.value ?? null }));
  const notes = [...offered.notes, ...list.declined.map((name) => ({ name, reason: `taken off ${LOCAL_VARIABLES_KEY} by hand, so it is not read` }))];
  return { credentials: offered.credentials, lines, notes };
}

function renderLocalFile({ stack, environment, names }) {
  const out = [
    `# ${PROSE_PRODUCT_TITLE} local values for stack "${stack}", environment "${environment}".`,
    "# Private: Git ignores this file. Fill it in on this machine and do not commit it.",
    "# One NAME=value per line. A line with nothing after the = counts as not set.",
  ];
  if (names.credentials.length) out.push("", "# Credentials, read by the credential references in stack.json and in imported steps.", ...names.credentials.map((name) => `${name}=`));
  if (names.lines.length) out.push("", `# Variables, read by {name} placeholders in this stack's requests. Each is named under "${LOCAL_VARIABLES_KEY}"`,
    "# for this environment in stack.json; a line that is not named there is not read.", ...names.lines.map((line) => `${line.name}=${line.value ?? ""}`));
  if (names.notes.length) out.push("", "# Defined in Postman and not usable from this file:", ...names.notes.map((note) => `#   ${label(note.name)}: ${note.reason}`));
  return `${out.join("\n")}\n`;
}

/** Add what an existing file lacks. No line the person filled in is touched, and none is removed. */
function mergeLocalFile(existing, names, removed = []) {
  const present = parseLocalFile(existing), added = [], filled = [];
  let text = existing;
  for (const line of names.lines) {
    if (line.value === null || present.get(line.name) !== "") continue;
    const pattern = new RegExp(`^([ \\t]*(?:export[ \\t]+)?${line.name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}[ \\t]*=)[ \\t]*\\r?$`, "m");
    if (!pattern.test(text)) continue;
    text = text.replace(pattern, (whole, head) => `${head}${line.value}`); filled.push(line.name);
  }
  const fresh = [...names.credentials.filter((name) => !present.has(name)).map((name) => ({ name, value: null })),
    ...names.lines.filter((line) => !present.has(line.name))];
  const block = (heading, rows) => { text = `${text}${text.endsWith("\n") || !text ? "" : "\n"}\n${heading}\n${rows.join("\n")}\n`; };
  if (fresh.length) {
    block("# Added by a later import.", fresh.map((line) => `${line.name}=${line.value ?? ""}`));
    added.push(...fresh.map((line) => line.name));
  }
  // A line that stays in the file and is no longer read is said so, once.
  const unread = removed.filter((item) => present.has(item.name));
  if (unread.length) block(`# A later import took these off ${LOCAL_VARIABLES_KEY}, so {name} placeholders no longer read their lines:`, unread.map((item) => `#   ${label(item.name)}: ${item.reason}`));
  return { text, added, filled };
}

// --- the plan --------------------------------------------------------------------------

const managed = (entry) => ({ baseUrl: entry?.baseUrl ?? null, auth: entry?.auth || null, envFile: entry?.envFile ?? null, production: Boolean(entry?.production) });
export const managedDigest = (entry) => sha256(stable(managed(entry)));
// Where an environment's base URL came from, as the record beside the suite
// says it. A host the collection spelled out in its request URLs and one it
// held in a collection variable are both the collection's own. The digest is
// of the URL as this import resolved it, so `export postman` can tell whether
// the stack environment still points there without the record holding it.
const BASE_URL_SOURCE = Object.freeze({ literal: "collection", collection: "collection", environment: "environment", globals: "globals" });
export const baseUrlDigest = (url) => sha256(String(url));
const baseUrlFact = (resolved) => resolved.state === "set" && BASE_URL_SOURCE[resolved.source] ? { source: BASE_URL_SOURCE[resolved.source], sha256: baseUrlDigest(resolved.url) } : null;
const factVariables = (file) => file.variables.map((v) => ({ name: label(v.key), type: v.type, enabled: v.enabled })).sort((a, b) => byName(a.name, b.name));

/**
 * Everything an import with environment files would do, decided before any
 * write. Throws a named refusal for input that cannot be planned at all.
 *
 *   files             parsed exports, in command-line order
 *   existing          the stack's current document, or null for a new stack
 *   previous          the facts sidecar of the last import, or null
 *   localFiles        environment name -> current text of its local file, or null
 *   withoutOrigin     request id -> the variable its URL opened with, or null,
 *                     for every request whose URL spelled out no host; null
 *                     when the importer did not say
 *   hostUnknown       ids of the requests the importer gave
 *                     IMPORT_REQUEST_HOST_UNKNOWN, or null
 */
export function planEnvironments({ stack, suite, title = null, existing = null, previous = null, files, collection, auth = null,
  literalBase = null, credentials = [], credentialSources = new Map(), stated = {}, replaceEdited = new Set(), copyPlainValues = false, localFiles = new Map(),
  stepReferences = null, withoutOrigin = null, hostUnknown = null }) {
  if (files.length > MAX_FILES) fail("IMPORT_ENVIRONMENT_FILE_LIMIT", `More environment files than this command reads at once (${MAX_FILES}).`);
  const globals = files.filter((file) => file.scope === "globals"), environments = files.filter((file) => file.scope !== "globals");
  if (!environments.length) fail("IMPORT_ENVIRONMENT_FILE_INVALID", "Only globals files were given; an environment export is needed to create a stack environment.",
    "Pass each Postman environment export after its own --environment-file.");
  const constants = new Map((Array.isArray(collection?.variable) ? collection.variable : [])
    .filter((v) => typeof v?.key === "string" && typeof v.value === "string" && /^https?:\/\//i.test(v.value)).map((v) => [v.key, v.value]));
  const runtimeNames = (Array.isArray(collection?.variable) ? collection.variable : [])
    .filter((v) => typeof v?.key === "string" && v.key && (v.value === "" || v.value === null || v.value === undefined)).map((v) => v.key);
  const base = baseUrlVariable(collection, files);
  const wanted = (set, file, name) => set?.has(name) || set?.has(file.name);
  const known = new Set(), names = new Map();
  for (const file of environments) {
    const name = stackEnvironmentName(file.name);
    if (!name) fail("IMPORT_ENVIRONMENT_NAME_INVALID", `The environment named '${label(file.name)}' has no letters or digits to make a stack environment name from.`,
      "Rename the environment in Postman and export it again.");
    if (names.has(name) && names.get(name).sha256 !== file.sha256)
      fail("IMPORT_ENVIRONMENT_NAME_CONFLICT", `Two environment files would both become the stack environment '${name}' ('${label(names.get(name).name)}' and '${label(file.name)}').`,
        "Import them separately, or rename one in Postman and export it again.");
    if (!names.has(name)) names.set(name, file);
    known.add(name); known.add(file.name);
  }
  for (const flag of ["production", "notProduction", "replaceEdited"]) for (const name of (flag === "replaceEdited" ? replaceEdited : stated[flag]) ?? [])
    if (!known.has(name)) fail("IMPORT_ENVIRONMENT_UNKNOWN", `No ${environments.some((file) => file.named) ? "environment named in this import" : "supplied environment file"} is named '${label(name)}'.`, `Environments in this import: ${[...names.keys()].join(", ")}.`);

  const document = existing ? structuredClone(existing) : { v: 1, name: stack, ...(title ? { title } : {}), environments: {} };
  const priorFacts = new Map((previous?.stack === stack && Array.isArray(previous?.environments) ? previous.environments : []).map((entry) => [entry.name, entry]));
  const entries = [], templates = [], facts = [], plainValues = new Map();
  for (const [name, file] of names) {
    const current = existing?.environments?.[name] ?? null, prior = priorFacts.get(name) ?? null;
    const resolved = base.variable ? environmentBaseUrl(file, base.variable, { globals, constants })
      : literalBase ? { state: "set", source: "literal", url: literalBase }
      : { state: "missing", reason: file.named ? "the collection spells out no host, and an environment named on the command line defines no base URL" : "no request takes its host from a variable an environment defines" };
    const counts = { defined: file.variables.length, secret: file.variables.filter((v) => v.type === "secret").length, disabled: file.variables.filter((v) => !v.enabled).length };
    const entry = { environment: name, source_name: label(file.name), source_sha256: file.sha256, scope: "environment", ...(file.named ? { named: true } : {}), variables: counts,
      base_url: { variable: base.variable, state: resolved.state, ...(resolved.source ? { source: resolved.source } : {}), ...(resolved.reason ? { reason: resolved.reason } : {}) } };
    const fact = { name, source_name: label(file.name), source_sha256: file.sha256, variables: factVariables(file) };
    // The list of names a placeholder may read, merged name by name into the
    // environment as this import leaves its other fields.
    const listFor = (credentialNames, managesFile, unmanaged) => {
      const offered = localNames(file, { globals, baseVariable: base.variable, credentials: credentialNames, credentialSources, runtimeNames, copyPlainValues });
      const list = planLocalVariables({ entry: document.environments[name], existed: Boolean(current), prior, offered, managesFile });
      if (list.next.length > LOCAL_VARIABLES_MAX)
        fail("IMPORT_ENVIRONMENT_VARIABLE_LIMIT", `Environment '${name}' would list ${list.next.length} variables under ${LOCAL_VARIABLES_KEY}; a stack environment lists at most ${LOCAL_VARIABLES_MAX}.`,
          "Remove the variables no request uses from the Postman environment, or import without the globals file.");
      if (list.changed) {
        const { [LOCAL_VARIABLES_KEY]: _replaced, ...rest } = document.environments[name];
        document.environments[name] = list.next.length ? { ...rest, [LOCAL_VARIABLES_KEY]: list.next } : rest;
      }
      const report = { listed: list.next.length, added: list.added.map(label), removed: list.removed.map((item) => ({ name: label(item.name), reason: item.reason })),
        kept: list.kept.map(label), declined: list.declined.map(label),
        // `by_hand` is false where listing the name would not open the line either.
        not_listed: [...offered.notes.map((note) => ({ name: label(note.name), reason: note.reason, by_hand: note.reason !== NOT_LISTED.unwritable && note.reason !== NOT_LISTED.credential })),
          ...list.unmanaged.map((variable) => ({ name: label(variable), reason: unmanaged, by_hand: true }))],
        next: howToList(stack, name) };
      return { offered, list, report, facts: { listed_by_import: list.facts.listed_by_import, ...(list.facts.taken_off_by_hand.length ? { taken_off_by_hand: list.facts.taken_off_by_hand } : {}) } };
    };
    if (resolved.state !== "set") {
      // A stack environment cannot exist without a base URL, and its local
      // file is found through the environment, so neither is written. An
      // environment already there keeps its fields; its list only loses a
      // name this export types secret.
      const kept = current ? listFor([...new Set([...credentials, ...referenceVariables(current.auth)])], false, "this import did not update the environment, so it added nothing to its list") : null;
      entries.push({ ...entry, action: current ? "kept" : "skipped", reason: resolved.reason, changes: [], ...(kept ? { local_variables: kept.report } : {}), local_file: { action: "none" } });
      // No base URL was resolved for it this time, and the record says so: it
      // does not repeat what an earlier import said about another collection.
      facts.push({ ...fact, base_url: null, written_sha256: prior?.written_sha256 ?? null, production_stated: prior?.production_stated ?? null, ...(kept?.facts ?? {}) });
      continue;
    }
    const says = wanted(stated.production, file, name) && wanted(stated.notProduction, file, name)
      ? fail("IMPORT_PRODUCTION_FLAGS_CONFLICT", `'${name}' was named by both --production and --not-production.`)
      : wanted(stated.production, file, name) ? "production" : wanted(stated.notProduction, file, name) ? "not-production" : null;
    const reading = productionReading(file.name, resolved.url), sameHost = current?.baseUrl === resolved.url;
    // The person's word wins. Without it, an environment already in stack.json
    // keeps its marking while its host is unchanged; anything new, or moved to
    // a host with no non-production sign, is protected until they say.
    const production = says ? says === "production" : current && sameHost ? Boolean(current.production)
      : reading.reading === "non-production" ? Boolean(current?.production) : true;
    const statedBefore = sameHost ? prior?.production_stated ?? null : null;
    const confirmed = Boolean(says ?? statedBefore) || !production || (Boolean(current?.production) && sameHost && !prior);
    const desired = { baseUrl: resolved.url, ...(auth ? { auth } : {}), envFile: localFilePath(name), ...(production ? { production: true } : {}) };
    const before = managed(current), after = managed(desired);
    const changes = MANAGED.filter((field) => before[field] !== after[field]);
    const owned = current && prior?.written_sha256 === managedDigest(current);
    const action = !current ? "create" : !changes.length ? "unchanged" : owned || wanted(replaceEdited, file, name) ? "update" : "kept";
    // An environment that already holds a reference and would hold another,
    // or none, is said in words: a step that names a reference its
    // environment does not hold is refused at run time.
    const credential = current && changes.includes("auth")
      ? credentialChange({ from: before.auth, to: after.auth, applied: action === "update", references: stepReferences }) : null;
    let written = current;
    if (action === "create" || action === "update") {
      written = { ...(current ?? {}), ...desired };
      if (!auth) delete written.auth;
      if (!production) { if (current && Object.hasOwn(current, "production")) written.production = false; else delete written.production; }
      document.environments[name] = written;
    }
    const managesFile = written?.envFile === localFilePath(name);
    const { offered, list, report, facts: listFacts } = listFor([...new Set([...credentials, ...referenceVariables(written?.auth)])], managesFile,
      "this environment's envFile is not the file import manages, so import adds nothing to its list");
    // The values the copy rule let through for this environment. They leave
    // this module only on the plan object, for the private files of saved
    // requests; nothing reports them.
    plainValues.set(name, new Map(offered.listable.filter((line) => line.value !== null).map((line) => [line.name, line.value])));
    const local = { action: "none" };
    if (managesFile) {
      const text = localFiles.get(name) ?? null, fileNames = localFileNames(offered, list);
      if (text === null) {
        Object.assign(local, { action: "create", path: projectPath(stack, name), added: [...fileNames.credentials, ...fileNames.lines.map((line) => line.name)],
          copied: fileNames.lines.filter((line) => line.value !== null).map((line) => line.name), not_usable: fileNames.notes.map((note) => ({ name: label(note.name), reason: note.reason })) });
        templates.push({ environment: name, path: localFilePath(name), text: renderLocalFile({ stack, environment: name, names: fileNames }) });
      } else {
        const merged = mergeLocalFile(text, fileNames, list.removed);
        Object.assign(local, { action: merged.text === text ? "unchanged" : "append", path: projectPath(stack, name), added: merged.added, copied: [...merged.filled,
          ...fileNames.lines.filter((line) => line.value !== null && merged.added.includes(line.name)).map((line) => line.name)] });
        if (merged.text !== text) templates.push({ environment: name, path: localFilePath(name), text: merged.text });
      }
    } else local.reason = "this environment's envFile is not the file import manages";
    entries.push({ ...entry, action, changes,
      ...(action === "kept" ? { reason: prior ? "changed by hand since the last import" : "not created by an import", next: `--replace-edited ${name}` } : {}),
      ...(credential ? { credential_reference: credential } : {}),
      production: { marked: Boolean(written?.production), reading: reading.reading, basis: reading.basis, stated: says ?? statedBefore, confirmed,
        ...(confirmed ? {} : { next: [`--production ${name}`, `--not-production ${name}`] }) },
      local_variables: report, local_file: local });
    facts.push({ ...fact, base_url: baseUrlFact(resolved), written_sha256: action === "kept" ? prior?.written_sha256 ?? null : managedDigest(written), production_stated: says ?? statedBefore, ...listFacts });
  }
  for (const file of globals) entries.push({ source_name: label(file.name), source_sha256: file.sha256, scope: "globals", action: "names-only",
    variables: { defined: file.variables.length, secret: file.variables.filter((v) => v.type === "secret").length, disabled: file.variables.filter((v) => !v.enabled).length } });
  const usable = Object.keys(document.environments);
  let written = document;
  if (usable.length && !Object.hasOwn(document.environments, document.default_environment ?? "")) {
    // The first environment that is not production, in the order given.
    const { environments: all, default_environment: _stale, ...rest } = document;
    written = { ...rest, default_environment: usable.find((name) => !all[name].production) ?? usable[0], environments: all };
  }
  const plan = { stack, created: !existing, changed: stable(written) !== stable(existing), document: written, entries, templates, base_url_variable: base.variable, other_host_variables: base.others,
    facts: { v: 1, source_kind: "postman-environment", suite, stack, base_url_variable: base.variable, environments: facts,
      // The requests whose host is not the base URL above: their URL names no
      // host, or opens with a variable that is not the base URL variable. An
      // environment's base URL is the collection's own host for every other
      // request, and for none of these. An import that takes no base URL has
      // no such variable to go by, and lists the requests the importer left
      // out for want of a host: the ones it tied to the stack's base URL are
      // not among them.
      ...(object(withoutOrigin) ? { host_unknown: base.variable === null && !literalBase && Array.isArray(hostUnknown) ? [...hostUnknown]
        : Object.keys(withoutOrigin).filter((id) => base.variable === null || withoutOrigin[id] !== base.variable) } : {}),
      globals: globals.map((file) => ({ source_name: label(file.name), source_sha256: file.sha256, variables: factVariables(file) })) } };
  // Not enumerable: a plan that is printed or serialized never carries a value.
  Object.defineProperty(plan, "plainValues", { value: plainValues, enumerable: false });
  return plan;
}

// --- what an import does to an environment's credential reference -----------------------
//
// `auth` in stack.json is the one reference an environment holds. An import
// takes it from the collection's own auth block, or from the steps when they
// all share one reference, so a collection that came back without that block
// would quietly take the reference away. The plan says it instead: the
// reference that goes, the one that comes, and how many of the suite's steps
// name a reference the environment would then not hold. A reference is a
// scheme and variable names; one that does not read as that is not repeated.
const shownReference = (reference) => reference === null ? null
  : parseAuthReference(reference) && !secretIn(reference, { allowAuthReferences: true }) ? reference : "a reference that is not repeated here";
function credentialChange({ from, to, applied, references }) {
  const named = Array.isArray(references) ? references.filter((reference) => typeof reference === "string" && reference !== "none") : null;
  return { action: from && to ? "replace" : from ? "remove" : "set", from: shownReference(from), to: shownReference(to), applied,
    ...(named ? { steps: references.length, steps_without_matching_reference: named.filter((reference) => !sameReference(reference, to)).length } : {}) };
}
function credentialLines(change, { dryRun, flag }) {
  const would = dryRun || !change.applied, lines = [];
  const act = { remove: `${would ? "would remove" : "removed"} ${change.from}; the imported collection gives this environment no reference`,
    replace: `${would ? "would replace" : "replaced"} ${change.from} with ${change.to}`,
    set: `${would ? "would set" : "set"} ${change.to}; the environment held none` }[change.action];
  lines.push(change.applied ? `    Credential reference: ${act}.` : `    Credential reference: ${change.from ?? "none"} stays. With ${flag} the import ${act}.`);
  if (change.steps === undefined) return lines;
  const left = change.steps_without_matching_reference;
  lines.push(left
    ? `    ${left} of this suite's ${change.steps} step(s) ${would ? "would then name" : "now name"} a credential reference this environment ${would ? "would not hold" : "does not hold"}; such a step is refused when it is run there.`
    : `    No step of this suite ${would ? "would then name" : "names"} a credential reference this environment ${would ? "would not hold" : "does not hold"}.`);
  return lines;
}

/** The plan for a person. Names, actions and reasons; never a value. */
export function renderEnvironmentPlan(plan, { cli = CLI_NAME, dryRun = false } = {}) {
  const lines = ["", `Environments for stack '${plan.stack}'${plan.created ? " (new stack)" : ""}${plan.base_url_variable ? `, base URL from {{${label(plan.base_url_variable)}}}` : ""}:`];
  for (const entry of plan.entries) {
    if (entry.scope === "globals") { lines.push(`  ${entry.source_name} (globals): ${entry.variables.defined} names read for every environment that does not define them itself; no environment created.`); continue; }
    // The verb is about the four fields; the list is managed apart from them.
    const listChanges = entry.local_variables?.added.length || entry.local_variables?.removed.length ? ` except its ${LOCAL_VARIABLES_KEY}` : "";
    const verb = { create: dryRun ? "would be created" : "created", update: dryRun ? "would be updated" : "updated", unchanged: `unchanged${listChanges}`, kept: `left as it is${listChanges}`, skipped: "not created" }[entry.action];
    const changes = entry.action === "create" || !entry.changes.length ? "" : `; ${entry.action === "kept" ? "import would change" : "changes"} ${entry.changes.join(", ")}`;
    lines.push(`  ${entry.environment} (${entry.named ? "named with --environment-name" : `from '${entry.source_name}'`}): ${verb}${changes}${entry.reason ? `; ${entry.reason}` : ""}.`);
    if (entry.action === "kept" && entry.changes.length) lines.push(`    To take the import's values for those fields: add ${entry.next}.`);
    if (entry.credential_reference) lines.push(...credentialLines(entry.credential_reference, { dryRun, flag: entry.next }));
    if (entry.production) {
      if (!entry.production.confirmed) lines.push(`    Marked production and not confirmed (${productionBasis(entry.production)}). Writes are refused there. Confirm with --production ${entry.environment}, or say it is not with --not-production ${entry.environment}.`);
      else if (entry.production.marked) lines.push("    Marked production.");
    }
    const list = entry.local_variables;
    if (list) {
      if (list.added.length) lines.push(`    ${LOCAL_VARIABLES_KEY}: ${dryRun ? "would list" : "lists"} ${list.added.join(", ")}, so a request can read ${list.added.length === 1 ? "that line" : "those lines"} of the private file.`);
      for (const item of list.removed) lines.push(`    ${LOCAL_VARIABLES_KEY}: ${dryRun ? "would take" : "takes"} ${item.name} off the list: ${item.reason}.`);
      if (list.kept.length) lines.push(`    ${LOCAL_VARIABLES_KEY}: keeps ${list.kept.join(", ")}, listed by hand.`);
      if (list.declined.length) lines.push(`    ${LOCAL_VARIABLES_KEY}: does not list ${list.declined.join(", ")} again, because ${list.declined.length === 1 ? "it was" : "they were"} taken off by hand. Add a name back by hand to use it.`);
      const named = (items) => items.map((item) => `${item.name} (${item.reason})`).join("; ");
      const open = list.not_listed.filter((item) => item.by_hand), closed = list.not_listed.filter((item) => !item.by_hand);
      if (open.length) lines.push(`    Not listed, so no request reads them from the private file: ${named(open)}.`, `    To let requests read one of those: ${list.next}.`);
      if (closed.length) lines.push(`    Not readable from the private file even when listed: ${named(closed)}.`);
    }
    const local = entry.local_file;
    if (local.action === "create") lines.push(`    Private file ${dryRun ? "would be written" : "written"}: ${local.path} lists ${local.added.length} name(s)${local.copied.length ? `, ${local.copied.length} with a copied plain value` : ""}${local.not_usable?.length ? `; ${local.not_usable.length} more cannot be used from it` : ""}.`);
    else if (local.action === "append") lines.push(`    Private file ${dryRun ? "would gain" : "gained"} ${local.added.length} name(s)${local.copied.length ? ` and ${local.copied.length} copied plain value(s)` : ""}; lines already filled in were not touched.`);
    else if (local.action === "unchanged") lines.push("    Private file unchanged.");
    else if (local.reason && entry.action !== "skipped") lines.push(`    No private file written: ${local.reason}.`);
  }
  if (plan.other_host_variables?.length) lines.push(`  Requests that take their host from ${plan.other_host_variables.map((name) => `{{${label(name)}}}`).join(", ")} are in the todo file: a stack has one base URL.`);
  if (!dryRun) lines.push(`  What is still missing, per environment: ${cli} import readiness --suite ${plan.facts.suite}`);
  return lines.join("\n");
}
const productionBasis = (production) => production.reading === "production" ? `its ${production.basis.join(" and ")} say${production.basis.length > 1 ? "" : "s"} production`
  : production.basis.includes("name-without-host") ? "its name says non-production but its host does not" : "nothing in its host says it is not production";

// --- readiness ----------------------------------------------------------------------------

const PLACEHOLDER = /(?<!\{)\{([A-Za-z_$][\w.$\[\]-]*)\}(?!\})/gu;
function placeholders(value, into) {
  if (typeof value === "string") for (const match of value.matchAll(PLACEHOLDER)) into.add(match[1]);
  else if (Array.isArray(value)) for (const item of value) placeholders(item, into);
  else if (object(value)) for (const child of Object.values(value)) placeholders(child, into);
  return into;
}
const sameReference = (left, right) => {
  const a = parseAuthReference(left), b = parseAuthReference(right);
  if (!a || !b || a.scheme !== b.scheme) return false;
  if (a.scheme === "header") return a.name.toLowerCase() === b.name.toLowerCase() && a.envVar === b.envVar;
  if (a.scheme === "query") return a.param === b.param && a.envVar === b.envVar;
  if (a.scheme === "oauth") return a.clientIdEnv === b.clientIdEnv && a.clientSecretEnv === b.clientSecretEnv;
  if (a.scheme === "basic") return a.usernameEnv === b.usernameEnv && a.passwordEnv === b.passwordEnv;
  return a.envVar === b.envVar;
};
/** What each step of a suite needs at run time: placeholder names not captured by an earlier step, and its credential reference. */
export function suiteNeeds(suite) {
  const captured = new Set(), steps = [];
  for (const [index, step] of (Array.isArray(suite?.requests) ? suite.requests : []).entries()) {
    const names = new Set();
    for (const match of String(step.path ?? "").matchAll(/\{([^{}]*)\}/gu)) if (match[1]) names.add(match[1]);
    placeholders([step.params, step.headers, step.body, step.expect], names);
    steps.push({ id: typeof step.id === "string" ? step.id : String(index + 1), variables: [...names].filter((name) => !captured.has(name)).sort(byName), auth: typeof step.auth === "string" ? step.auth : null });
    for (const name of Object.keys(object(step.capture) ? step.capture : {})) captured.add(name);
  }
  return steps;
}

/**
 * Per environment: which names are set, which are missing, and which requests
 * a missing one blocks. `state` is what the CLI read from this machine, by
 * name only:
 *   state.get(environment) = { file: { path, state }, credentials: Map(name -> source), committed: Set,
 *                              listed: Set, usable: Set, withheld: Map(name -> reason), refusal: name -> reason | null }
 * The last four are `placeholderState` of lib/local-variables.mjs, which holds the rule.
 */
export function readinessReport({ suite, stack, document, facts = null, state, todo = 0, only = null }) {
  const steps = suiteNeeds(suite);
  const defined = new Map((facts?.stack === stack && Array.isArray(facts?.environments) ? facts.environments : []).map((entry) => [entry.name, entry]));
  const environments = [];
  for (const [name, environment] of Object.entries(document.environments ?? {})) {
    if (only && name !== only) continue;
    const local = state.get(name), rows = new Map();
    const secretTyped = new Set((defined.get(name)?.variables ?? []).filter((variable) => variable.type === "secret").map((variable) => variable.name));
    const row = (variable, kind) => {
      if (rows.has(variable)) return rows.get(variable);
      let entry;
      if (kind === "credential") {
        const source = local.credentials.get(variable);
        entry = { name: variable, kind, state: source ? "set" : "missing", ...(source ? { source } : {}), blocks: [] };
      } else if (local.committed.has(variable)) entry = { name: variable, kind, state: "set", source: "stack-variables", blocks: [] };
      else if (local.usable.has(variable)) entry = { name: variable, kind, state: "set", source: "local-file", blocks: [] };
      else {
        // A line with a value that is not offered is withheld; with no value
        // it is missing, and the person is told now if filling it in would
        // not be enough.
        const filled = local.withheld.has(variable), reason = filled ? local.withheld.get(variable) : local.refusal(variable);
        const unlisted = reason === WITHHELD.unlisted;
        entry = { name: variable, kind, state: filled ? "withheld" : "missing",
          ...(!LOCAL_VARIABLE_NAME.test(variable) ? { reason: "the name cannot be written as NAME=value; set it under variables in stack.json" }
            : reason ? { reason: unlisted && secretTyped.has(variable) ? `${reason}; Postman types it secret` : reason, ...(unlisted ? { listed: false, next: howToList(stack, name) } : {}) } : {}),
          blocks: [] };
      }
      rows.set(variable, entry);
      return entry;
    };
    const blocked = [];
    for (const step of steps) {
      const missing = [];
      const reference = step.auth === "none" ? null : step.auth ?? environment.auth ?? null;
      const binding = step.auth && step.auth !== "none" && !sameReference(step.auth, environment.auth) ? step.auth : null;
      // The runner sends a step marked `none` only where the environment
      // holds no reference, so beside one it is not ready either.
      const absence = step.auth === "none" && Boolean(environment.auth);
      for (const variable of referenceVariables(reference)) { const entry = row(variable, "credential"); if (entry.state !== "set") { entry.blocks.push(step.id); missing.push(variable); } }
      for (const variable of step.variables) { const entry = row(variable, "variable"); if (entry.state !== "set") { entry.blocks.push(step.id); missing.push(variable); } }
      if (missing.length || binding || absence) blocked.push({ id: step.id, missing, ...(binding ? { needs_reference: binding } : {}), ...(absence ? { needs_no_reference: true } : {}) });
    }
    // Names the Postman file defined and no runnable request uses are shown
    // too when the environment lists them, or when the file holds a value for
    // one that is not listed; they block nothing.
    for (const variable of defined.get(name)?.variables ?? []) {
      if (!variable.enabled || variable.name === facts.base_url_variable || rows.has(variable.name)) continue;
      if (local.listed.has(variable.name) || local.withheld.get(variable.name) === WITHHELD.unlisted) row(variable.name, "variable");
    }
    // So is every name the environment lists, whoever listed it.
    for (const variable of [...local.listed].sort(byName)) if (!rows.has(variable)) row(variable, "variable");
    // What is left is the rest of the file: filled-in lines nothing here asked
    // for and the environment does not list. They are named, so the report
    // accounts for every line a placeholder could have reached.
    const unlisted = [...local.withheld].filter(([variable, reason]) => !rows.has(variable) && !local.listed.has(variable) && reason !== WITHHELD.reference)
      .map(([variable]) => label(variable)).sort(byName);
    const variables = [...rows.values()].sort((a, b) => (b.blocks.length ? 1 : 0) - (a.blocks.length ? 1 : 0) || byName(a.name, b.name));
    environments.push({ name, ...(defined.get(name)?.source_name ? { source_name: defined.get(name).source_name } : {}), production: Boolean(environment.production),
      local_file: { ...local.file, ...(unlisted.length ? { unlisted_lines: unlisted } : {}) }, variables, set: variables.filter((v) => v.state === "set").map((v) => v.name), missing: variables.filter((v) => v.state !== "set").map((v) => v.name),
      requests: { total: steps.length, ready: steps.length - blocked.length, blocked } });
  }
  return { v: 1, suite: suite.name ?? null, stack, requests: steps.length, todo, environments };
}

export function renderReadiness(report, { cli = CLI_NAME } = {}) {
  const lines = [`readiness: suite '${report.suite}' on stack '${report.stack}': ${report.requests} runnable request(s)${report.todo ? `, ${report.todo} more in the todo file` : ""}.`];
  for (const environment of report.environments) {
    const file = environment.local_file;
    lines.push("", `${environment.name}${environment.production ? " (production)" : ""}: ${environment.requests.ready} of ${environment.requests.total} request(s) ready.`);
    lines.push(`  private file: ${file.path ? `${file.path} (${file.state})` : file.state}`);
    for (const variable of environment.variables.filter((v) => v.state !== "set"))
      lines.push(`  ${variable.state === "withheld" ? "withheld" : "missing "} ${label(variable.name)} (${variable.kind})${variable.reason ? `: ${variable.reason}` : ""}${variable.blocks.length ? `; blocks ${variable.blocks.join(", ")}` : "; no runnable request uses it"}`,
        ...(variable.next ? [`           to let requests read it: ${variable.next}`] : []));
    if (file.unlisted_lines?.length) lines.push(`  not read by requests: ${file.unlisted_lines.length} other filled-in line(s) of the private file that ${LOCAL_VARIABLES_KEY} does not list (${file.unlisted_lines.join(", ")}).`);
    const ready = environment.variables.filter((v) => v.state === "set");
    if (ready.length) lines.push(`  set      ${ready.map((v) => `${label(v.name)} (${v.source})`).join(", ")}`);
    for (const blocked of environment.requests.blocked.filter((b) => b.needs_reference))
      lines.push(`  ${blocked.id} needs the credential reference ${blocked.needs_reference} on this environment's auth in stack.json.`);
    for (const blocked of environment.requests.blocked.filter((b) => b.needs_no_reference))
      lines.push(`  ${blocked.id} is marked as sending no credential, and this environment's auth in stack.json holds a reference; a run refuses it here.`);
    if (environment.requests.ready === environment.requests.total && environment.requests.total)
      lines.push(`  run it: ${cli} suite run ${report.suite} --env ${environment.name}`);
  }
  if (!report.environments.length) lines.push("", "This stack has no environment to report on.");
  return lines.join("\n");
}
