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

test("MIG-2-01: three environment files become three stack environments with their base URLs, and no secret value is committed", (t) => {
  const root = project(t), from = exportsFolder(t), source = write(from, "collection.json", ordersCollection());
  const { values, flags } = threeEnvironments(from);
  for (const own of Object.values(values)) assert.ok(secretIn(own.token) && !secretIn(own.phrase), "one secret-shaped value and one plain value typed secret per environment");
  const run = cli(root, ["import", source, ...flags]);
  assert.equal(run.status, 0, run.stderr);
  const stack = json(root, `${STACK}/stack.json`);
  assert.deepEqual(Object.keys(stack.environments), ["dev", "staging", "production"]);
  for (const name of ["dev", "staging", "production"]) {
    assert.equal(stack.environments[name].baseUrl, values[name].baseUrl);
    assert.equal(stack.environments[name].auth, "bearer:ORDERS_TOKEN");
  }
  // The suite is bound to that stack and takes its host from it.
  const suite = json(root, ".sannr/stacks/suites/orders.json");
  assert.equal(suite.stack, "orders");
  assert.deepEqual(suite.requests.map((step) => step.path), ["/tenants/{tenantId}/orders", "/health"]);
  // Everything Git would add, read whole: no token, no value of a variable
  // typed secret, and no other variable's value either.
  const files = committable(root);
  assert.ok(files.includes(`${STACK}/stack.json`) && files.includes(".sannr/stacks/suites/orders.environment-facts.json"));
  for (const file of files) {
    const body = text(root, file);
    assert.equal(secretIn(body, { allowAuthReferences: true }), null, `${file} holds nothing secret-shaped`);
    for (const own of Object.values(values)) for (const value of [own.token, own.phrase, own.tenant]) assert.ok(!body.includes(value), `${file} holds no variable value`);
  }
});

test("MIG-2-02: every other variable is listed by name in a private file the stack reads and Git does not show", (t) => {
  const root = project(t), from = exportsFolder(t), source = write(from, "collection.json", ordersCollection());
  const { values, flags } = threeEnvironments(from);
  const shapedPlain = shaped();
  write(from, "dev.postman_environment.json", environment("Dev", [variable("baseUrl", values.dev.baseUrl), variable("tenantId", values.dev.tenant),
    variable("ORDERS_TOKEN", values.dev.token, "secret"), variable("signingPhrase", values.dev.phrase, "secret"), variable("region", "eu-fixture"),
    variable("legacyCode", shapedPlain), variable("retired", "gone", "default", false), variable("order id", "17")]));
  assert.equal(cli(root, ["import", source, ...flags]).status, 0);
  const stack = json(root, `${STACK}/stack.json`);
  for (const name of ["dev", "staging", "production"]) {
    // Where the stack's local source reads: envFile, resolved from the stack folder.
    const path = join(STACK, stack.environments[name].envFile);
    assert.equal(path, join(STACK, "local", `${name}.env`));
    const lines = text(root, path).split("\n").filter((line) => line && !line.startsWith("#"));
    assert.ok(lines.includes("ORDERS_TOKEN=") && lines.includes("tenantId=") && lines.includes("signingPhrase="), `${name} lists its variables`);
    assert.ok(lines.every((line) => line.endsWith("=")), "names only, no value");
    assert.ok(!lines.some((line) => line.startsWith("baseUrl=")), "the base URL lives in stack.json");
    if (process.platform !== "win32") assert.equal(statSync(join(root, path)).mode & 0o077, 0, "readable by its owner only");
  }
  const dev = text(root, `${STACK}/local/dev.env`);
  assert.match(dev, /^region=$/m);
  // What cannot be a line is named with its reason, never dropped silently.
  assert.match(dev, /^#\s+retired: disabled in Postman$/m);
  assert.match(dev, /^#\s+order id: /m);
  // Git neither shows the private files nor would add them.
  assert.ok(!git(root, "status", "--porcelain", "--untracked-files=all").includes("/local/"));
  git(root, "add", "-A");
  assert.ok(!git(root, "ls-files").includes("/local/"));
  assert.ok(git(root, "ls-files").includes(".sannr/.gitignore"), "the ignore rule itself is committed");
  // Asked to, a later import copies a plain value into the private file: not
  // one typed secret, not one shaped like a credential, and not into a
  // committed file.
  const copied = cli(root, ["import", source, ...flags, "--copy-plain-values"]);
  assert.equal(copied.status, 0, copied.stderr);
  const after = text(root, `${STACK}/local/dev.env`);
  assert.match(after, new RegExp(`^tenantId=${values.dev.tenant}$`, "m"));
  assert.match(after, /^region=eu-fixture$/m);
  for (const empty of ["ORDERS_TOKEN", "signingPhrase", "legacyCode"]) assert.match(after, new RegExp(`^${empty}=$`, "m"), `${empty} is not copied`);
  for (const file of committable(root)) assert.ok(!text(root, file).includes(values.dev.tenant), `${file} did not receive the copied value`);
  assert.ok(!copied.stdout.includes(values.dev.tenant) && !copied.stderr.includes(values.dev.tenant));

  // A path Git already tracks is not private, whatever the ignore rule says.
  const tracked = project(t);
  mkdirSync(join(tracked, STACK, "local"), { recursive: true });
  write(tracked, `${STACK}/local/dev.env`, "# tracked by mistake\n");
  git(tracked, "add", "-f", `${STACK}/local/dev.env`);
  const refused = cli(tracked, ["import", source, ...flags]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /IMPORT_LOCAL_FILE_NOT_PRIVATE/);
  assert.equal(text(tracked, `${STACK}/local/dev.env`), "# tracked by mistake\n");
  assert.ok(!existsSync(join(tracked, STACK, "stack.json")), "nothing else was written");
});

test("MIG-2-03: readiness names what is missing per environment and what it blocks, and follows the private file without a new import", (t) => {
  const root = project(t), from = exportsFolder(t), source = write(from, "collection.json", ordersCollection());
  const { values, flags } = threeEnvironments(from);
  assert.equal(cli(root, ["import", source, ...flags]).status, 0);
  const read = () => { const run = cli(root, ["import", "readiness", "--json"]); assert.equal(run.status, 0, run.stderr); return Object.fromEntries(JSON.parse(run.stdout).environments.map((entry) => [entry.name, entry])); };
  const before = read();
  for (const name of ["dev", "staging", "production"]) {
    assert.deepEqual(before[name].missing.filter((missing) => missing !== "signingPhrase").sort(), ["ORDERS_TOKEN", "tenantId"]);
    assert.deepEqual(before[name].requests.blocked, [{ id: "list-orders", missing: ["ORDERS_TOKEN", "tenantId"] }, { id: "health", missing: ["ORDERS_TOKEN"] }]);
    assert.equal(before[name].requests.ready, 0);
  }
  // The person fills in one environment. No import is run again.
  fill(root, "dev", { ORDERS_TOKEN: values.dev.token });
  const partly = read();
  assert.deepEqual(partly.dev.requests.blocked, [{ id: "list-orders", missing: ["tenantId"] }]);
  assert.equal(partly.dev.requests.ready, 1);
  fill(root, "dev", { tenantId: values.dev.tenant });
  const after = read();
  assert.equal(after.dev.requests.ready, 2);
  assert.deepEqual(after.dev.set.sort(), ["ORDERS_TOKEN", "tenantId"]);
  assert.deepEqual(after.staging.requests.blocked, before.staging.requests.blocked, "another environment is untouched");
  // The same facts for a person.
  const human = cli(root, ["import", "readiness"]);
  assert.match(human.stdout, /dev: 2 of 2 request\(s\) ready/);
  assert.match(human.stdout, /staging: 0 of 2 request\(s\) ready/);
  assert.match(human.stdout, /missing\s+tenantId \(variable\); blocks list-orders/);
});

test("MIG-2-04: a re-import shows what would change before writing, and leaves an environment the person edited as it is", (t) => {
  const root = project(t), from = exportsFolder(t), source = write(from, "collection.json", ordersCollection());
  const first = threeEnvironments(from);
  assert.equal(cli(root, ["import", source, ...first.flags]).status, 0);
  // The person points staging somewhere else by hand, and fills in a value.
  const edited = json(root, `${STACK}/stack.json`);
  edited.environments.staging.baseUrl = "https://staging-b.orders.example.test/v2";
  write(root, `${STACK}/stack.json`, `${JSON.stringify(edited, null, 2)}\n`);
  fill(root, "dev", { tenantId: first.values.dev.tenant });
  // The team's files change: both hosts move and dev gains a variable.
  write(from, "dev.postman_environment.json", environment("Dev", [variable("baseUrl", "http://127.0.0.1:4011"), variable("tenantId", first.values.dev.tenant),
    variable("ORDERS_TOKEN", first.values.dev.token, "secret"), variable("signingPhrase", first.values.dev.phrase, "secret"), variable("region", "eu-fixture")]));
  write(from, "staging.postman_environment.json", environment("Staging", [variable("baseUrl", "https://staging-c.orders.example.test/v2"),
    variable("tenantId", first.values.staging.tenant), variable("ORDERS_TOKEN", first.values.staging.token, "secret")]));
  const stackBefore = text(root, `${STACK}/stack.json`), localBefore = text(root, `${STACK}/local/dev.env`);
  const preview = cli(root, ["import", source, ...first.flags, "--dry-run"]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /dev \(from 'Dev'\): would be updated; changes baseUrl/);
  assert.match(preview.stdout, /staging \(from 'Staging'\): left as it is; import would change baseUrl; changed by hand since the last import/);
  assert.match(preview.stdout, /--replace-edited staging/);
  assert.equal(text(root, `${STACK}/stack.json`), stackBefore, "a preview writes nothing");
  assert.equal(text(root, `${STACK}/local/dev.env`), localBefore);
  // The real import says the same before it writes.
  const applied = cli(root, ["import", source, ...first.flags]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.ok(applied.stdout.indexOf("dev (from 'Dev'): updated") < applied.stdout.indexOf(`wrote ${STACK}/stack.json`), "the plan is printed before the write");
  const now = json(root, `${STACK}/stack.json`);
  assert.equal(now.environments.dev.baseUrl, "http://127.0.0.1:4011");
  assert.equal(now.environments.staging.baseUrl, "https://staging-b.orders.example.test/v2", "the hand edit survives");
  // The private file gains the new name and keeps the line the person filled in.
  const local = text(root, `${STACK}/local/dev.env`);
  assert.match(local, new RegExp(`^tenantId=${first.values.dev.tenant}$`, "m"));
  assert.match(local, /^region=$/m);
  assert.ok(local.startsWith(localBefore), "nothing already in the file was rewritten");
  // Only the person's word replaces their edit.
  assert.equal(cli(root, ["import", source, ...first.flags, "--replace-edited", "staging"]).status, 0);
  assert.equal(json(root, `${STACK}/stack.json`).environments.staging.baseUrl, "https://staging-c.orders.example.test/v2");
});

test("MIG-2-05: an environment that looks like production is reported for confirmation and never written as non-production on a guess", (t) => {
  const root = project(t), from = exportsFolder(t), source = write(from, "collection.json", ordersCollection());
  const files = [
    write(from, "staging.json", environment("Staging", [variable("baseUrl", "https://staging.orders.example.test/v2"), variable("tenantId", plain("t"))])),
    // Production by name, on a host that says nothing.
    write(from, "production.json", environment("Production", [variable("baseUrl", "https://orders.fixture.internal/v2"), variable("tenantId", plain("t"))])),
    // No sign either way in the name or the host.
    write(from, "eu.json", environment("EU West", [variable("baseUrl", "https://eu.orders.fixture.internal/v2"), variable("tenantId", plain("t"))])),
    // A file named for staging that points at a host with no such sign.
    write(from, "mislabelled.json", environment("Staging B", [variable("baseUrl", "https://api.orders.fixture.internal/v2"), variable("tenantId", plain("t"))])),
  ];
  const flags = files.flatMap((file) => ["--environment-file", file]);
  const run = cli(root, ["import", source, ...flags]);
  assert.equal(run.status, 0, run.stderr);
  const stack = json(root, `${STACK}/stack.json`);
  assert.equal(stack.environments.staging.production, undefined);
  for (const name of ["production", "eu-west", "staging-b"]) assert.equal(stack.environments[name].production, true, `${name} is protected until the person says otherwise`);
  assert.equal(stack.default_environment, "staging", "the default is not a production environment");
  for (const name of ["production", "eu-west", "staging-b"]) assert.match(run.stdout, new RegExp(`Confirm with --production ${name}, or say it is not with --not-production ${name}`));
  const plan = Object.fromEntries(JSON.parse(cli(root, ["import", source, ...flags, "--json"]).stdout).report.environments.map((entry) => [entry.environment, entry.production]));
  assert.deepEqual([plan.production.reading, plan["eu-west"].reading, plan["staging-b"].reading, plan.staging.reading], ["production", "unknown", "unknown", "non-production"]);
  assert.deepEqual([plan.production.confirmed, plan["eu-west"].confirmed, plan.staging.confirmed], [false, false, true]);
  // The write refusal is on: a write to a protected environment is not sent.
  const refused = cli(root, ["request", "POST", "/orders", "--stack", "orders", "--env", "eu-west", "--body", "{}"]);
  assert.match(refused.stdout + refused.stderr, /PRODUCTION_WRITE_REFUSED/);
  // The person's word settles it, each way.
  const settled = cli(root, ["import", source, ...flags, "--production", "production", "--not-production", "EU West"]);
  assert.equal(settled.status, 0, settled.stderr);
  const after = json(root, `${STACK}/stack.json`);
  assert.equal(after.environments.production.production, true);
  assert.notEqual(after.environments["eu-west"].production, true);
  assert.equal(after.environments["staging-b"].production, true, "an environment nobody spoke for stays protected");
  assert.doesNotMatch(settled.stdout, /--not-production production|--production eu-west/);
});

test("MIG-2-07: with the private file filled in for one environment, an imported request runs against that environment's base URL with its variable", async (t) => {
  const root = project(t), seen = [];
  const api = createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization ?? null });
    res.setHeader("content-type", "application/json"); res.end("{}");
  });
  await new Promise((done) => api.listen(0, "127.0.0.1", done));
  t.after(() => api.close());
  const from = exportsFolder(t), source = write(from, "collection.json", ordersCollection());
  const { values, flags } = threeEnvironments(from, { dev: `http://127.0.0.1:${api.address().port}` });
  assert.equal(cli(root, ["import", source, ...flags]).status, 0);
  // Before the file is filled in, the step is refused and nothing is sent.
  const early = await cliAsync(root, ["suite", "run", "orders", "--env", "dev", "--json"]);
  assert.equal(JSON.parse(early.stdout).ok, false);
  assert.deepEqual(seen, []);
  fill(root, "dev", { ORDERS_TOKEN: values.dev.token, tenantId: values.dev.tenant });
  const ran = await cliAsync(root, ["suite", "run", "orders", "--env", "dev", "--json"]);
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const report = JSON.parse(ran.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.suites[0].steps.map((step) => [step.id, step.ok]), [["list-orders", true], ["health", true]]);
  assert.deepEqual(seen, [
    { url: `/tenants/${values.dev.tenant}/orders`, authorization: `Bearer ${values.dev.token}` },
    { url: "/health", authorization: `Bearer ${values.dev.token}` },
  ]);
});

test("MIG-2-08: importing and reading readiness send no request and print no value", async (t) => {
  const root = project(t);
  let requests = 0;
  const api = createServer((req, res) => { requests++; res.end("{}"); });
  await new Promise((done) => api.listen(0, "127.0.0.1", done));
  t.after(() => api.close());
  const base = `http://127.0.0.1:${api.address().port}`;
  const from = exportsFolder(t), source = write(from, "collection.json", ordersCollection());
  const { values, flags } = threeEnvironments(from, { dev: base, staging: `${base}/staging`, production: `${base}/production` });
  const outputs = [];
  for (const args of [["import", source, ...flags, "--dry-run"], ["import", source, ...flags, "--json"], ["import", source, ...flags, "--copy-plain-values"],
    ["import", "readiness"], ["import", "readiness", "--json"]]) {
    const run = await cliAsync(root, args);
    assert.equal(run.status, 0, `${args.slice(0, 2).join(" ")}: ${run.stderr}`);
    outputs.push(run.stdout, run.stderr);
  }
  fill(root, "dev", { ORDERS_TOKEN: values.dev.token });
  for (const args of [["import", "readiness"], ["import", "readiness", "--json"], ["import", source, ...flags]]) {
    const run = await cliAsync(root, args);
    assert.equal(run.status, 0, run.stderr);
    outputs.push(run.stdout, run.stderr);
  }
  assert.equal(requests, 0, "no request reached any environment's host");
  const printed = outputs.join("\n");
  for (const own of Object.values(values)) for (const value of [own.token, own.phrase, own.tenant, own.baseUrl]) assert.ok(!printed.includes(value), "no variable value is printed");
  assert.ok(!printed.includes(base));
  // Names are what the output is made of.
  assert.match(printed, /ORDERS_TOKEN/);
  assert.match(printed, /tenantId/);
});
