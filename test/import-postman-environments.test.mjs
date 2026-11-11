// Postman environment exports through `sannr import --environment-file`: the
// stack environments they become, the private file for everything else, the
// readiness report, and a run against a loopback server.
//
//   node --test --test-timeout=60000 test/import-postman-environments.test.mjs
//
// Every collection, environment and value here is synthetic and built in this
// file. Each test drives the installed command, because each claim is about
// what a person sees and what lands on disk.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { secretIn } from "../lib/verdicts.mjs";

const CLI = resolve("bin/cli.mjs");
const SCHEMA = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";
const STACK = ".sannr/stacks/orders";

// A project of its own, so nothing written can land in this checkout.
function project(t) {
  const root = mkdtempSync(join(tmpdir(), "import-postman-environments-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}
// The Postman exports live outside the project, as a download would, so the
// project holds only what the command wrote.
function exportsFolder(t) {
  const folder = mkdtempSync(join(tmpdir(), "postman-exports-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
const cleanEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("API_") && !/^ORDERS_/.test(key))),
  NO_COLOR: "1", API_USAGE_LOG: "/dev/null", API_CONTEXT_OFF: "1", ...extra });
function cli(root, args, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", timeout: 30000, env: cleanEnv(extraEnv) });
}
// A run talks to a server in this process, so the command must not block it.
const execFileAsync = promisify(execFile);
async function cliAsync(root, args, extraEnv = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", timeout: 30000, env: cleanEnv(extraEnv) });
    return { status: 0, stdout, stderr };
  } catch (error) { return { status: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }; }
}
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const json = (root, path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const text = (root, path) => readFileSync(join(root, path), "utf8");
const write = (root, name, value) => { const file = join(root, name); writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2)); return file; };

// Values a reader could not mistake for anything else. The credential-shaped
// ones are assembled here so this file carries no such literal itself.
const shaped = () => ["sk", "live", randomUUID().replaceAll("-", "")].join("_");
const plain = (word) => `${word}-${randomUUID().slice(0, 13)}`;

const passes = { listen: "test", script: { type: "text/javascript", exec: ['pm.test("ok", function () { pm.response.to.have.status(200); });'] } };
const bearer = (value) => ({ type: "bearer", bearer: [{ key: "token", value, type: "string" }] });
const request = (name, raw, extra = {}) => ({ name, request: { method: "GET", url: { raw }, ...extra }, event: [passes] });
const ordersCollection = () => ({ info: { name: "Orders", schema: SCHEMA }, auth: bearer("{{ORDERS_TOKEN}}"), item: [
  request("List orders", "{{baseUrl}}/tenants/{{tenantId}}/orders"),
  request("Health", "{{baseUrl}}/health"),
] });
const variable = (key, value, type = "default", enabled = true) => ({ key, value, type, enabled });
const environment = (name, values) => ({ id: randomUUID(), name, values, _postman_variable_scope: "environment", _postman_exported_using: "Postman/11.0.0" });

// Three deployments of one API, each with its own base URL, a tenant, a token
// typed secret, and a signing phrase typed secret that has no secret shape.
function threeEnvironments(folder, hosts = {}) {
  const values = {}, files = [];
  for (const [name, baseUrl] of [["Dev", hosts.dev ?? "http://127.0.0.1:4010"], ["Staging", hosts.staging ?? "https://staging.orders.example.test/v2"], ["Production", hosts.production ?? "https://orders.example.test/v2"]]) {
    const own = { baseUrl, tenant: plain(`tenant-${name.toLowerCase()}`), token: shaped(), phrase: plain("phrase") };
    values[name.toLowerCase()] = own;
    files.push(write(folder, `${name.toLowerCase()}.postman_environment.json`, environment(name, [
      variable("baseUrl", own.baseUrl), variable("tenantId", own.tenant), variable("ORDERS_TOKEN", own.token, "secret"), variable("signingPhrase", own.phrase, "secret"),
    ])));
  }
  return { files, values, flags: files.flatMap((file) => ["--environment-file", file]) };
}
// Every file Git would add: tracked or untracked, minus what it ignores.
const committable = (root) => git(root, "ls-files", "--cached", "--others", "--exclude-standard").split("\n").filter(Boolean);
const fill = (root, name, lines) => {
  const path = join(root, STACK, "local", `${name}.env`);
  let body = readFileSync(path, "utf8");
  for (const [key, value] of Object.entries(lines)) { assert.match(body, new RegExp(`^${key}=$`, "m"), `${key} has an empty line to fill`); body = body.replace(new RegExp(`^${key}=$`, "m"), `${key}=${value}`); }
  writeFileSync(path, body);
};

test("MIG-2-06: an auth block that names a variable imports under that name, and a literal credential still becomes the generic reference", (t) => {
  const root = project(t), from = exportsFolder(t), literal = shaped();
  assert.ok(secretIn(literal), "the planted literal has a credential's shape");
  const source = write(from, "collection.json", { info: { name: "Named", schema: SCHEMA }, auth: bearer("{{ORDERS_TOKEN}}"), item: [
    request("Inherits", "https://fixture.invalid/orders"),
    request("Literal", "https://fixture.invalid/literal", { auth: bearer(literal) }),
    request("Key", "https://fixture.invalid/key", { auth: { type: "apikey", apikey: [{ key: "key", value: "X-Orders-Key" }, { key: "value", value: "{{ordersKey}}" }, { key: "in", value: "header" }] } }),
  ] });
  const run = cli(root, ["import", source, "--json"]);
  assert.equal(run.status, 0, run.stderr);
  const preview = JSON.parse(run.stdout), auth = Object.fromEntries(preview.suite.requests.map((step) => [step.id, step.auth]));
  assert.equal(auth.inherits, "bearer:ORDERS_TOKEN");
  assert.equal(preview.report.environment.auth, "bearer:ORDERS_TOKEN");
  // A name that is not an environment-variable name is rewritten, and said so.
  assert.equal(auth.key, "header:X-Orders-Key:ORDERS_KEY");
  assert.deepEqual(preview.report.credential_references.map((entry) => [entry.variable, entry.env]), [["ORDERS_TOKEN", "ORDERS_TOKEN"], ["ordersKey", "ORDERS_KEY"]]);
  assert.equal(auth.literal, "bearer:POSTMAN_BEARER_TOKEN");
  assert.ok(!run.stdout.includes(literal) && !run.stderr.includes(literal), "the literal credential is omitted");
  // The saved suite carries the same references and passes the secret guards.
  const saved = cli(root, ["import", source]);
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(json(root, ".sannr/stacks/suites/named.json").requests.map((step) => step.auth), ["bearer:ORDERS_TOKEN", "bearer:POSTMAN_BEARER_TOKEN", "header:X-Orders-Key:ORDERS_KEY"]);
  assert.ok(!text(root, ".sannr/stacks/suites/named.json").includes(literal));
});

test("a placeholder takes its value from the environment's private file, and a credential never travels that way", async (t) => {
  // The credential here is plain-looking and plainly named on purpose, so only
  // the rule about names a credential reference uses can keep it out of a URL.
  const root = project(t), seen = [], login = plain("login"), tenant = plain("tenant"), shapedValue = shaped();
  const api = createServer((req, res) => { seen.push(req.url); res.setHeader("content-type", "application/json"); res.end("{}"); });
  await new Promise((done) => api.listen(0, "127.0.0.1", done));
  t.after(() => api.close());
  mkdirSync(join(root, STACK, "local"), { recursive: true });
  write(root, `${STACK}/stack.json`, { v: 1, name: "orders", default_environment: "dev", environments: { dev: {
    baseUrl: `http://127.0.0.1:${api.address().port}`, auth: "bearer:ORDERS_LOGIN", envFile: "local/dev.env", variables: { region: "committed-region" } } } });
  write(root, `${STACK}/local/dev.env`, [`ORDERS_LOGIN=${login}`, `tenantId=${tenant}`, "region=local-region", "sessionToken=not-shaped-but-named", `looksPlain=${shapedValue}`, ""].join("\n"));
  const step = (id, path) => ({ id, method: "GET", path, expect: [{ status: 200 }] });
  const suite = write(root, "suite.json", { stack: "orders", requests: [
    step("tenant", "/tenants/{tenantId}"), step("committed", "/regions/{region}"),
    // The credential a reference uses, a credential by name, a credential by shape.
    step("reference", "/leak/{ORDERS_LOGIN}"), step("named", "/leak/{sessionToken}"), step("shaped", "/leak/{looksPlain}"),
  ] });
  assert.equal(cli(root, ["suite", "save", "private", suite]).status, 0);
  const ran = await cliAsync(root, ["suite", "run", "private", "--env", "dev", "--json"]);
  const steps = Object.fromEntries(JSON.parse(ran.stdout).suites[0].steps.map((entry) => [entry.id, entry]));
  assert.equal(steps.tenant.ok, true);
  assert.equal(steps.committed.ok, true);
  for (const id of ["reference", "named", "shaped"]) assert.equal(steps[id].error?.code, "UNRESOLVED_PLACEHOLDER", `${id} is refused`);
  // What was sent: the private tenant, the committed region (stack.json wins
  // over the local line), and nothing for the three refused steps.
  assert.deepEqual(seen, [`/tenants/${tenant}`, "/regions/committed-region"]);
  assert.ok(!ran.stdout.includes(login) && !ran.stdout.includes(shapedValue));
});
