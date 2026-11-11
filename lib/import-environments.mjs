// Postman environment exports -> a stack's environments.
//
// A team on Postman keeps one environment file per deployment. This module
// turns those files into what a stack already has a place for:
//
//   - the base URL and the credential reference go to stack.json (committed);
//   - every other variable goes, BY NAME, into the environment's private local
//     file, the `envFile` the stack already reads;
//   - a names-only record of what each file defined goes beside the suite, so
//     the readiness report can be read again without the source files.
//
// The rules, each pinned by a test through the command:
//   - No value of any variable reaches a committed file except a base URL, and
//     never one Postman types secret or one shaped like a credential.
//   - Nothing here is printed with a value. A base URL is reported as set,
//     changed or missing; it is read in stack.json.
//   - An environment is never written as non-production on a guess.
//   - An environment the person changed is never overwritten without a flag,
//     and a line the person filled in is never rewritten.
//
// Pure functions. The CLI reads the files, asks Git and writes.
import { createHash } from "node:crypto";
import { secretIn, redactMetadataSecrets } from "./verdicts.mjs";
import { parseAuthReference } from "./auth-reference.mjs";
import { LOCAL_VARIABLE_NAME, credentialNamed, parseLocalFile } from "./local-variables.mjs";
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
    if (seen.has(key)) { const first = seen.get(key); first.repeated = true; first.enabled ||= enabled; continue; }
    const variable = { key, type: typeof entry.type === "string" ? entry.type.slice(0, 32) : null, enabled,
      value: typeof entry.value === "string" ? entry.value : entry.value === null || entry.value === undefined ? "" : String(entry.value) };
    seen.set(key, variable); variables.push(variable);
  }
  const fallback = String(file).split(/[\\/]/).pop().replace(/(\.postman_(?:environment|globals))?\.json$/i, "") || "environment";
  return { name: typeof document.name === "string" && document.name.trim() ? document.name.trim().slice(0, 200) : fallback,
    scope: document._postman_variable_scope === "globals" ? "globals" : "environment", variables, skipped, sha256: sha256(text) };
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

/**
 * What one environment's local file should offer: credential names, variable
 * lines and the names that cannot be lines, each with its reason.
 */
function localNames(environment, { globals, baseVariable, credentials, credentialSources, runtimeNames, copyPlainValues }) {
  const reserved = new Set(credentials), lines = [], notes = [], seen = new Set();
  const consider = (variable, origin) => {
    const name = variable.key;
    if (seen.has(name) || name === baseVariable) return;
    seen.add(name);
    // The variable an auth block names is listed once, under its reference name.
    if (credentialSources.has(name) || reserved.has(name)) return;
    if (!variable.enabled) { notes.push({ name, reason: "disabled in Postman" }); return; }
    if (!LOCAL_VARIABLE_NAME.test(name)) { notes.push({ name, reason: "the name cannot be written as NAME=value" }); return; }
    if (credentialNamed(name)) { notes.push({ name, reason: "reads like a credential, so a request cannot take it from this file as a plain variable" }); return; }
    lines.push({ name, origin, value: copyPlainValues && copyable(variable, name, reserved) ? variable.value : null });
  };
  for (const variable of environment.variables) consider(variable, "environment");
  for (const file of globals) for (const variable of file.variables) consider(variable, "globals");
  for (const name of runtimeNames) consider({ key: name, enabled: true, type: null, value: "" }, "collection");
  return { credentials: [...reserved].sort(byName), lines, notes };
}

function renderLocalFile({ stack, environment, names }) {
  const out = [
    `# ${PROSE_PRODUCT_TITLE} local values for stack "${stack}", environment "${environment}".`,
    "# Private: Git ignores this file. Fill it in on this machine and do not commit it.",
    "# One NAME=value per line. A line with nothing after the = counts as not set.",
  ];
  if (names.credentials.length) out.push("", "# Credentials, read by the credential references in stack.json and in imported steps.", ...names.credentials.map((name) => `${name}=`));
  if (names.lines.length) out.push("", "# Variables, read by {name} placeholders in this stack's requests.", ...names.lines.map((line) => `${line.name}=${line.value ?? ""}`));
  if (names.notes.length) out.push("", "# Defined in Postman and not usable from this file:", ...names.notes.map((note) => `#   ${label(note.name)}: ${note.reason}`));
  return `${out.join("\n")}\n`;
}

/** Add what an existing file lacks. No line the person filled in is touched. */
function mergeLocalFile(existing, names) {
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
  if (fresh.length) {
    text = `${text}${text.endsWith("\n") || !text ? "" : "\n"}\n# Added by a later import.\n${fresh.map((line) => `${line.name}=${line.value ?? ""}`).join("\n")}\n`;
    added.push(...fresh.map((line) => line.name));
  }
  return { text, added, filled };
}

// --- the plan --------------------------------------------------------------------------

const managed = (entry) => ({ baseUrl: entry?.baseUrl ?? null, auth: entry?.auth || null, envFile: entry?.envFile ?? null, production: Boolean(entry?.production) });
export const managedDigest = (entry) => sha256(stable(managed(entry)));
const factVariables = (file) => file.variables.map((v) => ({ name: label(v.key), type: v.type, enabled: v.enabled })).sort((a, b) => byName(a.name, b.name));

/**
 * Everything an import with environment files would do, decided before any
 * write. Throws a named refusal for input that cannot be planned at all.
 *
 *   files             parsed exports, in command-line order
 *   existing          the stack's current document, or null for a new stack
 *   previous          the facts sidecar of the last import, or null
 *   localFiles        environment name -> current text of its local file, or null
 */
export function planEnvironments({ stack, suite, title = null, existing = null, previous = null, files, collection, auth = null,
  literalBase = null, credentials = [], credentialSources = new Map(), stated = {}, replaceEdited = new Set(), copyPlainValues = false, localFiles = new Map() }) {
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
    if (!known.has(name)) fail("IMPORT_ENVIRONMENT_UNKNOWN", `No supplied environment file is named '${label(name)}'.`, `Environments in this import: ${[...names.keys()].join(", ")}.`);

  const document = existing ? structuredClone(existing) : { v: 1, name: stack, ...(title ? { title } : {}), environments: {} };
  const priorFacts = new Map((previous?.stack === stack && Array.isArray(previous?.environments) ? previous.environments : []).map((entry) => [entry.name, entry]));
  const entries = [], templates = [], facts = [];
  for (const [name, file] of names) {
    const current = existing?.environments?.[name] ?? null, prior = priorFacts.get(name) ?? null;
    const resolved = base.variable ? environmentBaseUrl(file, base.variable, { globals, constants })
      : literalBase ? { state: "set", source: "literal", url: literalBase } : { state: "missing", reason: "no request takes its host from a variable an environment defines" };
    const counts = { defined: file.variables.length, secret: file.variables.filter((v) => v.type === "secret").length, disabled: file.variables.filter((v) => !v.enabled).length };
    const entry = { environment: name, source_name: label(file.name), source_sha256: file.sha256, scope: "environment", variables: counts,
      base_url: { variable: base.variable, state: resolved.state, ...(resolved.source ? { source: resolved.source } : {}), ...(resolved.reason ? { reason: resolved.reason } : {}) } };
    const fact = { name, source_name: label(file.name), source_sha256: file.sha256, variables: factVariables(file) };
    if (resolved.state !== "set") {
      // A stack environment cannot exist without a base URL, and its local
      // file is found through the environment, so neither is written.
      entries.push({ ...entry, action: current ? "kept" : "skipped", reason: resolved.reason, changes: [], local_file: { action: "none" } });
      facts.push({ ...fact, written_sha256: prior?.written_sha256 ?? null, production_stated: prior?.production_stated ?? null });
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
    let written = current;
    if (action === "create" || action === "update") {
      written = { ...(current ?? {}), ...desired };
      if (!auth) delete written.auth;
      if (!production) { if (current && Object.hasOwn(current, "production")) written.production = false; else delete written.production; }
      document.environments[name] = written;
    }
    const offered = localNames(file, { globals, baseVariable: base.variable, credentials: [...new Set([...credentials, ...referenceVariables(written?.auth)])],
      credentialSources, runtimeNames, copyPlainValues });
    const local = { action: "none" };
    if (written?.envFile === localFilePath(name)) {
      const text = localFiles.get(name) ?? null;
      if (text === null) {
        Object.assign(local, { action: "create", path: projectPath(stack, name), added: [...offered.credentials, ...offered.lines.map((line) => line.name)],
          copied: offered.lines.filter((line) => line.value !== null).map((line) => line.name), not_usable: offered.notes.map((note) => ({ name: label(note.name), reason: note.reason })) });
        templates.push({ environment: name, path: localFilePath(name), text: renderLocalFile({ stack, environment: name, names: offered }) });
      } else {
        const merged = mergeLocalFile(text, offered);
        Object.assign(local, { action: merged.text === text ? "unchanged" : "append", path: projectPath(stack, name), added: merged.added, copied: [...merged.filled,
          ...offered.lines.filter((line) => line.value !== null && merged.added.includes(line.name)).map((line) => line.name)] });
        if (merged.text !== text) templates.push({ environment: name, path: localFilePath(name), text: merged.text });
      }
    } else local.reason = "this environment's envFile is not the file import manages";
    entries.push({ ...entry, action, changes,
      ...(action === "kept" ? { reason: prior ? "changed by hand since the last import" : "not created by an import", next: `--replace-edited ${name}` } : {}),
      production: { marked: Boolean(written?.production), reading: reading.reading, basis: reading.basis, stated: says ?? statedBefore, confirmed,
        ...(confirmed ? {} : { next: [`--production ${name}`, `--not-production ${name}`] }) },
      local_file: local });
    facts.push({ ...fact, written_sha256: action === "kept" ? prior?.written_sha256 ?? null : managedDigest(written), production_stated: says ?? statedBefore });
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
  return { stack, created: !existing, changed: stable(written) !== stable(existing), document: written, entries, templates, base_url_variable: base.variable, other_host_variables: base.others,
    facts: { v: 1, source_kind: "postman-environment", suite, stack, base_url_variable: base.variable, environments: facts,
      globals: globals.map((file) => ({ source_name: label(file.name), source_sha256: file.sha256, variables: factVariables(file) })) } };
}

/** The environment-variable names a credential reference reads. */
export function referenceVariables(reference) {
  const auth = reference && reference !== "none" ? parseAuthReference(reference) : null;
  if (!auth) return [];
  return auth.scheme === "oauth" ? [auth.clientIdEnv, auth.clientSecretEnv] : auth.scheme === "basic" ? [auth.usernameEnv, auth.passwordEnv] : [auth.envVar];
}

/** The plan for a person. Names, actions and reasons; never a value. */
export function renderEnvironmentPlan(plan, { cli = CLI_NAME, dryRun = false } = {}) {
  const lines = ["", `Environments for stack '${plan.stack}'${plan.created ? " (new stack)" : ""}${plan.base_url_variable ? `, base URL from {{${label(plan.base_url_variable)}}}` : ""}:`];
  for (const entry of plan.entries) {
    if (entry.scope === "globals") { lines.push(`  ${entry.source_name} (globals): ${entry.variables.defined} names offered to every environment; no environment created.`); continue; }
    const verb = { create: dryRun ? "would be created" : "created", update: dryRun ? "would be updated" : "updated", unchanged: "unchanged", kept: "left as it is", skipped: "not created" }[entry.action];
    const changes = entry.action === "create" || !entry.changes.length ? "" : `; ${entry.action === "kept" ? "import would change" : "changes"} ${entry.changes.join(", ")}`;
    lines.push(`  ${entry.environment} (from '${entry.source_name}'): ${verb}${changes}${entry.reason ? `; ${entry.reason}` : ""}.`);
    if (entry.action === "kept" && entry.changes.length) lines.push(`    To take the import's values for those fields: add ${entry.next}.`);
    if (entry.production) {
      if (!entry.production.confirmed) lines.push(`    Marked production and not confirmed (${productionBasis(entry.production)}). Writes are refused there. Confirm with --production ${entry.environment}, or say it is not with --not-production ${entry.environment}.`);
      else if (entry.production.marked) lines.push("    Marked production.");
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
 *   state.get(environment) = { file: { path, state }, credentials: Map(name -> source),
 *                              usable: Set, withheld: Map(name -> reason), committed: Set }
 */
export function readinessReport({ suite, stack, document, facts = null, state, todo = 0, only = null }) {
  const steps = suiteNeeds(suite);
  const defined = new Map((facts?.stack === stack && Array.isArray(facts?.environments) ? facts.environments : []).map((entry) => [entry.name, entry]));
  const environments = [];
  for (const [name, environment] of Object.entries(document.environments ?? {})) {
    if (only && name !== only) continue;
    const local = state.get(name), rows = new Map();
    const row = (variable, kind) => {
      if (rows.has(variable)) return rows.get(variable);
      let entry;
      if (kind === "credential") {
        const source = local.credentials.get(variable);
        entry = { name: variable, kind, state: source ? "set" : "missing", ...(source ? { source } : {}), blocks: [] };
      } else if (local.committed.has(variable)) entry = { name: variable, kind, state: "set", source: "stack-variables", blocks: [] };
      else if (local.usable.has(variable)) entry = { name: variable, kind, state: "set", source: "local-file", blocks: [] };
      else if (local.withheld.has(variable)) entry = { name: variable, kind, state: "withheld", reason: local.withheld.get(variable), blocks: [] };
      else entry = { name: variable, kind, state: "missing", ...(LOCAL_VARIABLE_NAME.test(variable) ? {} : { reason: "the name cannot be written as NAME=value; set it under variables in stack.json" }), blocks: [] };
      rows.set(variable, entry);
      return entry;
    };
    const blocked = [];
    for (const step of steps) {
      const missing = [];
      const reference = step.auth === "none" ? null : step.auth ?? environment.auth ?? null;
      const binding = step.auth && step.auth !== "none" && !sameReference(step.auth, environment.auth) ? step.auth : null;
      for (const variable of referenceVariables(reference)) { const entry = row(variable, "credential"); if (entry.state !== "set") { entry.blocks.push(step.id); missing.push(variable); } }
      for (const variable of step.variables) { const entry = row(variable, "variable"); if (entry.state !== "set") { entry.blocks.push(step.id); missing.push(variable); } }
      if (missing.length || binding) blocked.push({ id: step.id, missing, ...(binding ? { needs_reference: binding } : {}) });
    }
    // Names the Postman file defined and no runnable request uses are listed
    // too, so the report covers the whole file; they block nothing.
    for (const variable of defined.get(name)?.variables ?? []) {
      if (!variable.enabled || variable.name === facts.base_url_variable || rows.has(variable.name)) continue;
      if (LOCAL_VARIABLE_NAME.test(variable.name) && !credentialNamed(variable.name)) row(variable.name, "variable");
    }
    const variables = [...rows.values()].sort((a, b) => (b.blocks.length ? 1 : 0) - (a.blocks.length ? 1 : 0) || byName(a.name, b.name));
    environments.push({ name, ...(defined.get(name)?.source_name ? { source_name: defined.get(name).source_name } : {}), production: Boolean(environment.production),
      local_file: local.file, variables, set: variables.filter((v) => v.state === "set").map((v) => v.name), missing: variables.filter((v) => v.state !== "set").map((v) => v.name),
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
      lines.push(`  ${variable.state === "withheld" ? "withheld" : "missing "} ${label(variable.name)} (${variable.kind})${variable.reason ? `: ${variable.reason}` : ""}${variable.blocks.length ? `; blocks ${variable.blocks.join(", ")}` : "; no runnable request uses it"}`);
    const ready = environment.variables.filter((v) => v.state === "set");
    if (ready.length) lines.push(`  set      ${ready.map((v) => `${label(v.name)} (${v.source})`).join(", ")}`);
    for (const blocked of environment.requests.blocked.filter((b) => b.needs_reference))
      lines.push(`  ${blocked.id} needs the credential reference ${blocked.needs_reference} on this environment's auth in stack.json.`);
    if (environment.requests.ready === environment.requests.total && environment.requests.total)
      lines.push(`  run it: ${cli} suite run ${report.suite} --env ${environment.name}`);
  }
  if (!report.environments.length) lines.push("", "This stack has no environment to report on.");
  return lines.join("\n");
}
