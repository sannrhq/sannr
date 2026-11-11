// The local file of a stack environment (`envFile` in stack.json) holds lines of
// NAME=value that never leave the machine. Credential references have always
// read it. This module is the second reader: it answers which of those lines a
// `{name}` placeholder may take, and it is the only place that rule lives, so
// the step runner and the readiness report cannot disagree about it.
//
// A placeholder puts a value into a URL, a header or a body, where it is
// recorded and shown. A credential must never travel that way, so a line is
// withheld from placeholders when its name is one a credential reference of
// the stack uses, when its name reads like a credential, or when its value has
// a credential's shape. A withheld line is not an error here: the step that
// needed it is refused by the runner exactly as if the line were absent.
//
// Nothing in this module writes, sends or logs, and it never returns a value
// to a caller that asked only for names.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { SECRET_PARAMS, CREDENTIAL_SHAPED_HEADER } from "./curl.mjs";
import { secretIn } from "./verdicts.mjs";

export const LOCAL_FILE_BYTES = 256 * 1024;
// What a line's name may be. Wider than an environment-variable name on
// purpose: Postman variables are often `tenant-id` or `api.version`, and the
// runner's placeholder grammar accepts both.
export const LOCAL_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
// Wider than the request-shape guard on purpose: a miss would carry a
// credential into a request, a false hit only leaves a step refused.
export const CREDENTIAL_WORD = /token|secret|passw|jwt|bearer|credential|session|cookie|signature|api[-_]?key|auth(?!or)|otp|nonce/i;
export const credentialNamed = (name) => SECRET_PARAMS.test(name) || CREDENTIAL_SHAPED_HEADER.test(name)
  || CREDENTIAL_WORD.test(name) || Boolean(secretIn(name));

export const WITHHELD = Object.freeze({
  reference: "a credential reference of this stack uses this name",
  name: "the name reads like a credential, so a request cannot take it as a plain variable",
  value: "the value has the shape of a credential",
});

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

/**
 * The lines of these files that a placeholder may take.
 *   usable    name -> value, for the runner
 *   withheld  name -> reason, for a line that is filled in but not offered
 *   empty     names present with no value
 * `reserved` holds the environment-variable names the stack's credential
 * references use. `only` limits the answer to the names a caller needs.
 */
export function localVariables(paths, { reserved = new Set(), only = null } = {}) {
  const usable = Object.create(null), withheld = new Map(), empty = new Set();
  for (const path of paths ?? []) {
    for (const [name, value] of readLocalFile(path).entries) {
      if ((only && !only.has(name)) || Object.hasOwn(usable, name) || withheld.has(name)) continue;
      if (value === "") { empty.add(name); continue; }
      if (reserved.has(name)) withheld.set(name, WITHHELD.reference);
      else if (credentialNamed(name)) withheld.set(name, WITHHELD.name);
      else if (secretIn(value)) withheld.set(name, WITHHELD.value);
      else { usable[name] = value; empty.delete(name); }
    }
  }
  for (const name of Object.keys(usable)) empty.delete(name);
  for (const name of withheld.keys()) empty.delete(name);
  return { usable, withheld, empty };
}
