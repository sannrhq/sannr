// The local file of a stack environment (`envFile` in stack.json) holds lines of
// NAME=value that never leave the machine. Credential references have always
// read it. This module is the second reader: it answers which of those lines a
// `{name}` placeholder may take, and it is the only place that rule lives, so
// the step runner and the readiness report cannot disagree about it.
//
// A placeholder puts a value into a URL, a header or a body, where it is sent
// to the stack's host, recorded and shown. So the file is closed to
// placeholders unless the committed stack.json opens a line by name. Two
// gates, and a line has to pass both:
//
//   1. The environment lists the name. `localVariables` in that environment's
//      entry in stack.json is a list of names. No key, an empty list and a
//      name that is not on it all mean the same thing: the line is not
//      offered. This holds for any `envFile`, including one a person already
//      kept before this stack existed.
//   2. The line is not a credential. A listed line is still withheld when a
//      credential reference of the stack or of the step uses its name, when
//      its name reads like a credential, or when its value has a credential's
//      shape. Listing a name never overrides this.
//
// A withheld line is not an error here: the step that needed it is refused by
// the runner exactly as if the line were absent.
//
// Both gates are applied in `offered` below, and the list and the reference
// names are derived here from the stack document. No caller passes a set of
// allowed names, so no caller can pass too many.
//
// Nothing in this module writes, sends or logs. The runner gets values only
// for the names it asked for; the readiness report gets names and reasons and
// never a value.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { SECRET_PARAMS, SECRET_HEADERS, CREDENTIAL_SHAPED_HEADER } from "./curl.mjs";
import { secretIn } from "./verdicts.mjs";
import { parseAuthReference } from "./auth-reference.mjs";

export const LOCAL_FILE_BYTES = 256 * 1024;
// What a line's name may be. Wider than an environment-variable name on
// purpose: Postman variables are often `tenant-id` or `api.version`, and the
// runner's placeholder grammar accepts both.
export const LOCAL_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
/** The per-environment key in stack.json that lists the names a placeholder may read. */
export const LOCAL_VARIABLES_KEY = "localVariables";
export const LOCAL_VARIABLES_MAX = 1000;
// Wider than the request-shape guard on purpose: a miss would carry a
// credential into a request, a false hit only leaves a step refused.
export const CREDENTIAL_WORD = /token|secret|passw|jwt|bearer|credential|session|cookie|signature|api[-_]?key|auth(?!or)|otp|nonce/i;
// The word list lets `author` through and `authorization` with it, so the
// header names the client already treats as secret are asked as well.
export const credentialNamed = (name) => SECRET_PARAMS.test(name) || SECRET_HEADERS.test(name) || CREDENTIAL_SHAPED_HEADER.test(name)
  || CREDENTIAL_WORD.test(name) || Boolean(secretIn(name));

export const WITHHELD = Object.freeze({
  unlisted: `this environment's ${LOCAL_VARIABLES_KEY} in stack.json does not list this name`,
  reference: "a credential reference of this stack uses this name",
  name: "the name reads like a credential, so a request cannot take it as a plain variable",
  value: "the value has the shape of a credential",
});

/** Why a `localVariables` value is not a usable list, or null. Never repeats an entry that is not a name. */
export function localVariablesProblem(value) {
  if (!Array.isArray(value)) return "must be an array of variable names";
  if (value.length > LOCAL_VARIABLES_MAX) return `lists more than ${LOCAL_VARIABLES_MAX} names`;
  const seen = new Set();
  for (const name of value) {
    if (typeof name !== "string" || !LOCAL_VARIABLE_NAME.test(name))
      return "holds an entry that is not a variable name (letters, digits, _, . and -, beginning with a letter or _)";
    if (seen.has(name)) return `lists '${name}' twice`;
    seen.add(name);
  }
  return null;
}

/** The environment-variable names a credential reference reads. */
export function referenceVariables(reference) {
  const auth = reference && reference !== "none" ? parseAuthReference(reference) : null;
  if (!auth) return [];
  return auth.scheme === "oauth" ? [auth.clientIdEnv, auth.clientSecretEnv] : auth.scheme === "basic" ? [auth.usernameEnv, auth.passwordEnv] : [auth.envVar];
}

/** `NAME=value` lines; the first line for a name wins; `#` starts a comment line. */
export function parseLocalFile(text) {
  const entries = new Map();
  for (const line of String(text).split("\n")) {
    const found = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]{0,127})\s*=(.*)$/.exec(line.replace(/\r$/, ""));
    if (!found || entries.has(found[1])) continue;
    const raw = found[2].trim();
    entries.set(found[1], /^(["']).*\1$/.test(raw) && raw.length >= 2 ? raw.slice(1, -1) : raw);
  }
  return entries;
}

/** One local file as `{ state, entries }`. A missing, oversized, linked or
 *  unreadable file is a state, never an exception, and yields no entries. */
export function readLocalFile(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > LOCAL_FILE_BYTES) return { state: "unreadable", entries: new Map() };
    const buffer = Buffer.alloc(stat.size);
    let bytes = 0;
    while (bytes < buffer.length) { const count = readSync(fd, buffer, bytes, buffer.length - bytes, null); if (!count) break; bytes += count; }
    return { state: "present", entries: parseLocalFile(buffer.subarray(0, bytes).toString("utf8")) };
  } catch (error) {
    return { state: error?.code === "ENOENT" || error?.code === "ENOTDIR" ? "absent" : "unreadable", entries: new Map() };
  } finally { if (fd !== undefined) closeSync(fd); }
}

// The names the selected environment lists. Anything that is not a list of
// names reads as an empty list: the stack loader refuses such a document, and
// this must not be the place where a malformed one opens the file.
function listedNames(document, environment) {
  const environments = document?.environments;
  const entry = environments && typeof environment === "string" && Object.hasOwn(environments, environment) ? environments[environment] : null;
  const list = entry && Object.hasOwn(entry, LOCAL_VARIABLES_KEY) ? entry[LOCAL_VARIABLES_KEY] : null;
  return new Set(Array.isArray(list) ? list.filter((name) => typeof name === "string" && LOCAL_VARIABLE_NAME.test(name)) : []);
}
// Every name a credential reference of the stack reads, in any environment,
// with the references the caller's steps carry themselves.
function reservedNames(document, references) {
  const reserved = new Set();
  const all = [...Object.values(document?.environments ?? {}).map((environment) => environment?.auth), ...(references ?? [])];
  for (const reference of all) if (typeof reference === "string") for (const name of referenceVariables(reference)) reserved.add(name);
  return reserved;
}

// What the name alone decides. A reason listing cannot cure comes first, so
// nobody is told to list a credential.
function nameReason(name, listed, reserved) {
  if (reserved.has(name)) return WITHHELD.reference;
  if (credentialNamed(name)) return WITHHELD.name;
  if (!listed.has(name)) return WITHHELD.unlisted;
  return null;
}
/** The rule. Null when a placeholder may take this line, otherwise why not. */
function offered(name, value, listed, reserved) {
  return nameReason(name, listed, reserved) ?? (secretIn(value) ? WITHHELD.value : null);
}

// The first filled-in line for a name decides it; a later file is not consulted for that name.
function classify(files, listed, reserved, only) {
  const usable = Object.create(null), withheld = new Map(), empty = new Set();
  for (const path of files ?? []) {
    for (const [name, value] of readLocalFile(path).entries) {
      if ((only && !only.has(name)) || Object.hasOwn(usable, name) || withheld.has(name)) continue;
      if (value === "") { empty.add(name); continue; }
      const reason = offered(name, value, listed, reserved);
      if (reason) withheld.set(name, reason); else usable[name] = value;
    }
  }
  for (const name of [...Object.keys(usable), ...withheld.keys()]) empty.delete(name);
  return { usable, withheld, empty };
}

/**
 * For the step runner: the values a placeholder may take, for the names asked
 * for and no others.
 *   document     the stack's stack.json
 *   environment  the name of the environment the step is sent to
 *   files        that environment's local file, resolved
 *   references   the step's own credential reference, when it carries one
 *   names        the placeholder names nothing else resolved
 * The file is not opened when the environment lists none of those names.
 */
export function placeholderValues({ document, environment, files, references = [], names }) {
  const listed = listedNames(document, environment);
  const wanted = new Set([...(names ?? [])].filter((name) => listed.has(name)));
  if (!wanted.size) return Object.create(null);
  return classify(files, listed, reservedNames(document, references), wanted).usable;
}

/**
 * For the readiness report: the state of every line, by name.
 *   listed    the names the environment lists
 *   usable    names a placeholder may take now
 *   withheld  name -> reason, for a line that is filled in but not offered
 *   empty     names present with nothing after the =
 *   refusal   name -> why a filled-in line of that name would still not be
 *             offered, or null: what to tell someone before they fill it in
 * No value is returned.
 */
export function placeholderState({ document, environment, files, references = [] }) {
  const listed = listedNames(document, environment), reserved = reservedNames(document, references);
  const { usable, withheld, empty } = classify(files, listed, reserved, null);
  return { listed, usable: new Set(Object.keys(usable)), withheld, empty, refusal: (name) => nameReason(name, listed, reserved) };
}
