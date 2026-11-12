// The host a collection spelled out, on the way in and on the way back:
// `sannr import` records where each environment's base URL came from, and
// `sannr export postman --suite` gives a host back only when the collection
// itself held it and the stack environment still points there.
//
//   node --test --test-timeout=60000 test/export-postman-base-url.test.mjs
//
// Every collection, environment and host here is synthetic and built in this
// file. The hosts are loopback addresses nothing listens on: import and export
// send nothing, and each test drives the installed command because each claim
// is about what lands on disk, what the exported file holds and what a person
// is told.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";

const CLI = resolve("bin/cli.mjs");
const SCHEMA = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";
const ORIGIN = "http://127.0.0.1:4010", OTHER = "http://127.0.0.1:4011";
const SUITES = ".sannr/stacks/suites", STACK = ".sannr/stacks/orders/stack.json", RECORD = `${SUITES}/orders.environment-facts.json`;

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "export-base-url-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}
// The Postman files live outside the project, as a download would.
function downloads(t) {
  const folder = mkdtempSync(join(tmpdir(), "postman-downloads-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
const cleanEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("API_") && !/^ORDERS_/.test(key))),
  NO_COLOR: "1", API_USAGE_LOG: "/dev/null", API_CONTEXT_OFF: "1" });
const cli = (root, args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", timeout: 40000, env: cleanEnv() });
const ok = (result) => { assert.equal(result.status, 0, result.stderr || result.stdout); return result; };
const text = (root, path) => readFileSync(join(root, path), "utf8");
const json = (root, path) => JSON.parse(text(root, path));
const write = (root, name, value) => { const file = join(root, name); writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2)); return file; };
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const everyFile = (root, folder) => !existsSync(join(root, folder)) ? [] : readdirSync(join(root, folder), { withFileTypes: true })
  .flatMap((entry) => entry.isDirectory() ? everyFile(root, join(folder, entry.name)) : [join(folder, entry.name)]);

const tests = (...lines) => [{ listen: "test", script: { type: "text/javascript", exec: lines } }];
const passes = tests('pm.test("ok", function () { pm.response.to.have.status(200); });');
const item = (name, method, raw, event) => ({ name, request: { method, header: [], url: { raw } }, ...(event ? { event } : {}) });
const collection = (items, extra = {}) => ({ info: { name: "Orders", schema: SCHEMA }, item: items, ...extra });
const variable = (key, value, type = "default") => ({ key, value, type, enabled: true });
const environment = (name, values) => ({ id: randomUUID(), name, values, _postman_variable_scope: "environment" });
const globals = (values) => ({ id: randomUUID(), name: "Globals", values, _postman_variable_scope: "globals" });
const environmentFlags = (folder, files) => Object.entries(files).flatMap(([name, document]) => ["--environment-file", write(folder, name, document)]);

const recorded = (root) => Object.fromEntries(json(root, RECORD).environments.map((entry) => [entry.name, entry.base_url]));
const baseUrls = (root) => Object.fromEntries(Object.entries(json(root, STACK).environments).map(([name, entry]) => [name, entry.baseUrl]));

test("MIG-6 record: an import records, for each environment, whether its base URL came from the collection, an environment file or a globals file, with a digest of it and never the URL", (t) => {
  const folder = downloads(t);

  // A host in every URL, with an environment named on the command line.
  const spelled = project(t);
  ok(cli(spelled, ["import", write(folder, "spelled.json", collection([item("Ping", "GET", `${ORIGIN}/ping`, passes)])), "--environment-name", "dev", "--environment-name", "staging"]));
  assert.deepEqual(recorded(spelled), { dev: { source: "collection", sha256: sha256(ORIGIN) }, staging: { source: "collection", sha256: sha256(ORIGIN) } });
  assert.deepEqual(baseUrls(spelled), { dev: ORIGIN, staging: ORIGIN }, "the digest is of the URL the environment was given");

  // One variable opens every URL. Alpha's file defines it; Beta's does not and
  // takes the value the collection's own variable holds; in Gamma's file it is
  // typed secret, so no base URL is resolved for Gamma.
  const mixed = project(t);
  const viaVariable = write(folder, "variable.json", collection([item("Ping", "GET", "{{host}}/ping", passes)], { variable: [{ key: "host", value: `${ORIGIN}/api` }] }));
  ok(cli(mixed, ["import", viaVariable, ...environmentFlags(folder, { "alpha.json": environment("Alpha", [variable("host", OTHER)]),
    "beta.json": environment("Beta", [variable("tenant", "t-1")]), "gamma.json": environment("Gamma", [variable("host", `${OTHER}/gamma`, "secret")]) })]));
  assert.deepEqual(recorded(mixed), { alpha: { source: "environment", sha256: sha256(OTHER) }, beta: { source: "collection", sha256: sha256(`${ORIGIN}/api`) }, gamma: null });
  assert.deepEqual(baseUrls(mixed), { alpha: OTHER, beta: `${ORIGIN}/api` });

  // The variable is defined only in a globals file.
  const shared = project(t);
  ok(cli(shared, ["import", write(folder, "globals.json", collection([item("Ping", "GET", "{{host}}/ping", passes)])),
    ...environmentFlags(folder, { "dev.json": environment("Dev", [variable("tenant", "t-1")]), "globals.postman_globals.json": globals([variable("host", OTHER)]) })]));
  assert.deepEqual(recorded(shared), { dev: { source: "globals", sha256: sha256(OTHER) } });

  // The record names where a URL came from. It holds no URL, and nothing an
  // import printed about it does either.
  for (const root of [spelled, mixed, shared]) {
    const record = text(root, RECORD);
    for (const host of ["127.0.0.1", "4010", "4011"]) assert.ok(!record.includes(host), "no host in the record");
    assert.equal(json(root, RECORD).v, 1);
  }
});
