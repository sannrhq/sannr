// Postman environment exports through `sannr import --environment-file`: the
// stack environments they become, the private file for everything else, the
// list of names a request may read from that file, the readiness report, and
// runs against a loopback server.
//
//   node --test --test-timeout=60000 test/import-postman-environments.test.mjs
//
// Every collection, environment and value here is synthetic and built in this
// file. Each test drives the installed command, because each claim is about
// what a person sees and what lands on disk.

import './helpers/isolated-home.mjs';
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

test("MIG-2-12 and MIG-2-13: listing a name does not open a credential, and an envFile with no list offers nothing to a placeholder", async (t) => {
  // A stack written by hand, as a person who never ran import would have it.
  // The credential is plain-looking and plainly named on purpose, so only the
  // rule about names a credential reference uses can keep it out of a URL.
  const root = project(t), seen = [], login = plain("login"), tenant = plain("tenant"), shapedValue = shaped();
  const api = createServer((req, res) => { seen.push({ url: req.url, authorization: req.headers.authorization ?? null }); res.setHeader("content-type", "application/json"); res.end("{}"); });
  await new Promise((done) => api.listen(0, "127.0.0.1", done));
  t.after(() => api.close());
  const base = `http://127.0.0.1:${api.address().port}`, common = { baseUrl: base, auth: "bearer:ORDERS_LOGIN", envFile: "local/shared.env" };
  const stack = (dev) => write(root, `${STACK}/stack.json`, { v: 1, name: "orders", default_environment: "dev", environments: {
    // Every name the file holds is listed here, the three credentials included.
    dev: { ...common, variables: { region: "committed-region" }, localVariables: dev },
    // The same file, with no list and with an empty one.
    unlisted: common, empty: { ...common, localVariables: [] } } });
  mkdirSync(join(root, STACK, "local"), { recursive: true });
  stack(["ORDERS_LOGIN", "authorization", "looksPlain", "region", "sessionToken", "tenantId"]);
  write(root, `${STACK}/local/shared.env`, [`ORDERS_LOGIN=${login}`, `tenantId=${tenant}`, "region=local-region", "sessionToken=not-shaped-but-named",
    "authorization=plain-but-a-header-name", `looksPlain=${shapedValue}`, ""].join("\n"));
  const step = (id, path) => ({ id, method: "GET", path, expect: [{ status: 200 }] });
  const suite = write(root, "suite.json", { stack: "orders", requests: [
    step("tenant", "/tenants/{tenantId}"), step("committed", "/regions/{region}"),
    // The credential a reference uses, two credentials by name (a word, and a
    // header the client treats as secret), a credential by shape.
    step("reference", "/leak/{ORDERS_LOGIN}"), step("named", "/leak/{sessionToken}"), step("header", "/leak/{authorization}"), step("shaped", "/leak/{looksPlain}"),
    step("whoami", "/whoami"),
  ] });
  assert.equal(cli(root, ["suite", "save", "private", suite]).status, 0);
  const run = async (environment) => {
    seen.length = 0;
    const ran = await cliAsync(root, ["suite", "run", "private", "--env", environment, "--json"]);
    for (const value of [login, shapedValue]) assert.ok(!ran.stdout.includes(value), "no credential is printed");
    return Object.fromEntries(JSON.parse(ran.stdout).suites[0].steps.map((entry) => [entry.id, entry]));
  };
  const listed = await run("dev");
  assert.equal(listed.tenant.ok, true);
  assert.equal(listed.committed.ok, true);
  for (const id of ["reference", "named", "header", "shaped"]) assert.equal(listed[id].error?.code, "UNRESOLVED_PLACEHOLDER", `${id} is refused although its name is listed`);
  // What was sent: the listed tenant, the committed region (stack.json wins
  // over the local line), the credential only as the credential, and nothing
  // for the four refused steps.
  assert.deepEqual(seen.map((request) => request.url), [`/tenants/${tenant}`, "/regions/committed-region", "/whoami"]);
  // With no list, and with an empty one, no line is offered: the tenant step
  // is refused and never sent. The credential reference still reads the file.
  for (const environment of ["unlisted", "empty"]) {
    const closed = await run(environment);
    assert.equal(closed.tenant.error?.code, "UNRESOLVED_PLACEHOLDER", `${environment}: the tenant line is not offered`);
    assert.equal(closed.whoami.ok, true);
    assert.deepEqual(seen, [{ url: "/whoami", authorization: `Bearer ${login}` }], `${environment}: only the step without a placeholder was sent`);
  }
  // A list that is not a list of names refuses the stack before anything is sent.
  stack(["tenantId", "not a name"]);
  seen.length = 0;
  const malformed = await cliAsync(root, ["suite", "run", "private", "--env", "dev", "--json"]);
  assert.match(malformed.stdout + malformed.stderr, /STACK_CONFIG_INVALID/);
  assert.deepEqual(seen, []);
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
  // The collection has a variable with no value, which Postman gives no type.
  const root = project(t), from = exportsFolder(t), source = write(from, "collection.json", { ...ordersCollection(), variable: [{ key: "cursor", value: "" }] });
  const three = threeEnvironments(from), values = three.values;
  // A globals file: one plain variable, one with no type and one typed secret.
  const flags = [...three.flags, "--environment-file", write(from, "team.postman_globals.json", { ...environment("Team", [variable("gPlain", "g-fixture"),
    { key: "gUntyped", value: "g-says-nothing", enabled: true }, variable("gSecret", plain("g"), "secret")]), _postman_variable_scope: "globals" })];
  const shapedPlain = shaped();
  // Dev also has a plain variable, one typed default whose value is shaped
  // like a credential, one with no type at all, one with the type an old
  // export used, one disabled and one whose name cannot be a line.
  write(from, "dev.postman_environment.json", environment("Dev", [variable("baseUrl", values.dev.baseUrl), variable("tenantId", values.dev.tenant),
    variable("ORDERS_TOKEN", values.dev.token, "secret"), variable("signingPhrase", values.dev.phrase, "secret"), variable("region", "eu-fixture"),
    variable("legacyCode", shapedPlain), { key: "untyped", value: "says-nothing", enabled: true }, variable("oldStyle", "says-text", "text"),
    variable("retired", "gone", "default", false), variable("order id", "17")]));
  const imported = cli(root, ["import", source, ...flags]);
  assert.equal(imported.status, 0, imported.stderr);
  const stack = json(root, `${STACK}/stack.json`);
  // What import lists for placeholders: the variables Postman types plain, and no other.
  assert.deepEqual(stack.environments.dev.localVariables, ["gPlain", "region", "tenantId"]);
  assert.deepEqual(stack.environments.staging.localVariables, ["gPlain", "tenantId"]);
  const lines = (name) => text(root, join(STACK, stack.environments[name].envFile)).split("\n").filter((line) => line && !line.startsWith("#"));
  for (const name of ["dev", "staging", "production"]) {
    // Where the stack's local source reads: envFile, resolved from the stack folder.
    const path = join(STACK, stack.environments[name].envFile);
    assert.equal(path, join(STACK, "local", `${name}.env`));
    // One line for the credential and one for each listed name; nothing else is a line.
    assert.deepEqual(lines(name).sort(), ["ORDERS_TOKEN=", ...stack.environments[name].localVariables.map((variable) => `${variable}=`)].sort(), `${name}: names only, and only the listed ones`);
    if (process.platform !== "win32") assert.equal(statSync(join(root, path)).mode & 0o077, 0, "readable by its owner only");
  }
  // What is not a line is named with its reason, in the file and by the
  // command, never dropped silently.
  const dev = text(root, `${STACK}/local/dev.env`);
  for (const name of ["signingPhrase", "legacyCode", "untyped", "oldStyle", "retired", "order id", "cursor", "gUntyped", "gSecret"]) {
    assert.match(dev, new RegExp(`^#\\s+${name}: \\S`, "m"), `${name} is explained in the private file`);
    assert.ok(imported.stdout.includes(name), `${name} is reported by the import`);
  }
  assert.match(imported.stdout, /add the name to "localVariables" under environment 'dev'/);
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
  assert.match(after, /^ORDERS_TOKEN=$/m, "a credential is not copied");
  for (const value of [values.dev.token, values.dev.phrase, shapedPlain, "says-nothing", "says-text", "g-says-nothing"]) assert.ok(!after.includes(value), "only a listed line receives a value");
  assert.match(after, /^gPlain=g-fixture$/m);
  assert.deepEqual(lines("dev").map((line) => line.split("=")[0]).sort(), ["ORDERS_TOKEN", "gPlain", "region", "tenantId"], "copying adds no line");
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

test("MIG-2-09 and MIG-2-10: a line the environment does not list is never sent, a variable Postman types secret is never listed, and readiness says so without a value", async (t) => {
  const root = project(t), seen = [];
  const api = createServer((req, res) => { seen.push(req.url); res.setHeader("content-type", "application/json"); res.end("{}"); });
  await new Promise((done) => api.listen(0, "127.0.0.1", done));
  t.after(() => api.close());
  const from = exportsFolder(t), source = write(from, "collection.json", ordersCollection());
  const { values, flags } = threeEnvironments(from, { dev: `http://127.0.0.1:${api.address().port}` });
  assert.equal(cli(root, ["import", source, ...flags]).status, 0);
  // The signing phrase is typed secret and its name does not read like a
  // credential: import does not list it and gives it no line.
  assert.deepEqual(json(root, `${STACK}/stack.json`).environments.dev.localVariables, ["tenantId"]);
  assert.doesNotMatch(text(root, `${STACK}/local/dev.env`), /^signingPhrase=/m);
  // The file then holds what a person's own environment file could hold: a
  // value for the secret-typed variable and five lines import knows nothing of.
  fill(root, "dev", { ORDERS_TOKEN: values.dev.token, tenantId: values.dev.tenant });
  const own = { signingPhrase: values.dev.phrase, DB_PASS: plain("pass"), ENCRYPTION_KEY: plain("key"), LICENSE: plain("license"), PIN: plain("pin"), INTERNAL_HOST: plain("host") };
  writeFileSync(join(root, STACK, "local", "dev.env"), `${text(root, `${STACK}/local/dev.env`)}${Object.entries(own).map(([name, value]) => `${name}=${value}`).join("\n")}\n`);
  // A step names each one: in a path, in a header and in a body.
  const probe = write(root, "probe.json", { stack: "orders", requests: [
    ...["signingPhrase", "DB_PASS", "ENCRYPTION_KEY", "INTERNAL_HOST"].map((name) => ({ id: name, method: "GET", path: `/echo/{${name}}`, expect: [{ status: 200 }] })),
    { id: "PIN", method: "GET", path: "/echo", headers: { "X-Probe": "{PIN}" }, expect: [{ status: 200 }] },
    { id: "LICENSE", method: "POST", path: "/echo", body: { license: "{LICENSE}" }, expect: [{ status: 200 }] },
  ] });
  assert.equal(cli(root, ["suite", "save", "probe", probe]).status, 0);
  const ran = await cliAsync(root, ["suite", "run", "probe", "--env", "dev", "--json"]);
  const steps = JSON.parse(ran.stdout).suites[0].steps;
  assert.equal(steps.length, 6);
  for (const entry of steps) assert.equal(entry.error?.code, "UNRESOLVED_PLACEHOLDER", `${entry.id} is refused`);
  assert.deepEqual(seen, [], "nothing reached the server");
  // Readiness reports each as withheld, with the edit that would list it, and
  // counts the requests that need them as blocked.
  const outputs = [ran.stdout, ran.stderr];
  const read = cli(root, ["import", "readiness", "--suite", "probe", "--json"]);
  assert.equal(read.status, 0, read.stderr);
  const dev = JSON.parse(read.stdout).environments.find((entry) => entry.name === "dev");
  for (const name of Object.keys(own)) {
    const row = dev.variables.find((entry) => entry.name === name);
    assert.equal(row.state, "withheld", `${name} is withheld`);
    assert.equal(row.listed, false);
    assert.match(row.next, /localVariables/);
    assert.deepEqual(row.blocks, [name]);
  }
  assert.equal(dev.requests.ready, 0);
  // For the imported suite, the secret-typed variable is withheld too and the
  // other five are named as lines no request can read.
  const imported = cli(root, ["import", "readiness", "--suite", "orders", "--json"]);
  const orders = JSON.parse(imported.stdout).environments.find((entry) => entry.name === "dev");
  assert.equal(orders.variables.find((entry) => entry.name === "signingPhrase").state, "withheld");
  assert.deepEqual(orders.local_file.unlisted_lines, ["DB_PASS", "ENCRYPTION_KEY", "INTERNAL_HOST", "LICENSE", "PIN"]);
  assert.equal(orders.requests.ready, 2, "the listed tenant and the credential still work");
  const human = cli(root, ["import", "readiness", "--suite", "probe"]);
  outputs.push(read.stdout, read.stderr, imported.stdout, human.stdout, human.stderr);
  for (const value of [...Object.values(own), values.dev.token]) assert.ok(!outputs.join("\n").includes(value), "no value is printed");
});

test("MIG-2-14: a re-import takes a variable the export now types secret off the list, keeps a name added by hand, leaves one taken off by hand off, and says so before it writes", async (t) => {
  const root = project(t), seen = [];
  const api = createServer((req, res) => { seen.push(req.url); res.setHeader("content-type", "application/json"); res.end("{}"); });
  await new Promise((done) => api.listen(0, "127.0.0.1", done));
  t.after(() => api.close());
  const from = exportsFolder(t), source = write(from, "collection.json", ordersCollection());
  const { values, flags } = threeEnvironments(from, { dev: `http://127.0.0.1:${api.address().port}` });
  const devFile = (tenantType, extra = []) => write(from, "dev.postman_environment.json", environment("Dev", [variable("baseUrl", values.dev.baseUrl), variable("tenantId", values.dev.tenant, tenantType),
    variable("ORDERS_TOKEN", values.dev.token, "secret"), variable("signingPhrase", values.dev.phrase, "secret"), variable("region", "eu-fixture"), ...extra]));
  devFile("default", [variable("legacyFlag", "on")]);
  assert.equal(cli(root, ["import", source, ...flags]).status, 0);
  const list = () => json(root, `${STACK}/stack.json`).environments.dev.localVariables;
  assert.deepEqual(list(), ["legacyFlag", "region", "tenantId"]);
  fill(root, "dev", { ORDERS_TOKEN: values.dev.token, tenantId: values.dev.tenant });
  // By hand: region is taken off, and two names are added, one of which
  // Postman types secret.
  const edited = json(root, `${STACK}/stack.json`);
  edited.environments.dev.localVariables = ["legacyFlag", "shipping", "signingPhrase", "tenantId"];
  write(root, `${STACK}/stack.json`, `${JSON.stringify(edited, null, 2)}\n`);
  // The team retypes the tenant as secret, drops one plain variable and adds another.
  devFile("secret", [variable("warehouse", "w-1")]);
  const stackBefore = text(root, `${STACK}/stack.json`), localBefore = text(root, `${STACK}/local/dev.env`);
  const preview = cli(root, ["import", source, ...flags, "--json"]);
  assert.equal(preview.status, 0, preview.stderr);
  const planned = JSON.parse(preview.stdout).report.environments.find((entry) => entry.environment === "dev").local_variables;
  assert.deepEqual(planned.added, ["warehouse"]);
  // Off the list: the name import listed that the file no longer has, and
  // both names the file types secret, the one a person listed included.
  assert.deepEqual(planned.removed.map((item) => item.name).sort(), ["legacyFlag", "signingPhrase", "tenantId"]);
  for (const item of planned.removed.filter((entry) => entry.name !== "legacyFlag")) assert.match(item.reason, /secret/);
  assert.deepEqual(planned.kept, ["shipping"]);
  assert.deepEqual(planned.declined, ["region"]);
  assert.equal(text(root, `${STACK}/stack.json`), stackBefore, "a preview writes nothing");
  // The real import says the same before it writes.
  const applied = cli(root, ["import", source, ...flags]);
  assert.equal(applied.status, 0, applied.stderr);
  const wrote = applied.stdout.indexOf(`wrote ${STACK}/stack.json`);
  for (const name of ["tenantId", "signingPhrase", "legacyFlag", "warehouse", "shipping", "region"]) {
    const said = applied.stdout.search(new RegExp(`localVariables: [^\\n]*\\b${name}\\b`));
    assert.ok(said >= 0 && said < wrote, `${name} is reported before the write`);
  }
  assert.deepEqual(list(), ["shipping", "warehouse"]);
  // The line the person filled in is still in the file, and is no longer sent.
  assert.ok(text(root, `${STACK}/local/dev.env`).startsWith(localBefore), "nothing already in the file was rewritten");
  const ran = await cliAsync(root, ["suite", "run", "orders", "--env", "dev", "--json"]);
  const steps = Object.fromEntries(JSON.parse(ran.stdout).suites[0].steps.map((entry) => [entry.id, entry]));
  assert.equal(steps["list-orders"].error?.code, "UNRESOLVED_PLACEHOLDER");
  assert.deepEqual(seen, ["/health"], "the tenant did not reach the server");
  // --replace-edited is about the four fields: it neither restores the name
  // taken off by hand nor removes the one added by hand.
  assert.equal(cli(root, ["import", source, ...flags, "--replace-edited", "dev"]).status, 0);
  assert.deepEqual(list(), ["shipping", "warehouse"]);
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

test("MIG-3-12: an import that would remove or replace an environment's credential reference says so before it writes, with both references and the steps left without one", (t) => {
  const root = project(t), from = exportsFolder(t);
  const key = { type: "apikey", apikey: [{ key: "key", value: "X-Orders-Key" }, { key: "value", value: "{{ORDERS_KEY}}" }, { key: "in", value: "header" }] };
  const flags = ["--environment-file", write(from, "dev.postman_environment.json", environment("Dev", [variable("baseUrl", "http://127.0.0.1:4010")])), "--suite", "orders"];
  const collection = (auth, items) => ({ info: { name: "Orders", schema: SCHEMA }, ...(auth ? { auth } : {}), item: items });
  const authOf = () => json(root, `${STACK}/stack.json`).environments.dev.auth ?? null;
  // What the plan says about environment dev: the printed lines, and the same
  // decision in the JSON plan. Neither command writes.
  const plan = (file, ...extra) => {
    const dry = cli(root, ["import", file, ...flags, "--dry-run", ...extra]), preview = cli(root, ["import", file, ...flags, "--json", ...extra]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(preview.status, 0, preview.stderr);
    return { said: dry.stdout.slice(dry.stdout.indexOf("dev (from 'Dev')")),
      reference: JSON.parse(preview.stdout).report.environments.find((entry) => entry.environment === "dev").credential_reference ?? null };
  };

  // The collection's own block is the environment's reference; one request brings another.
  const first = write(from, "first.json", collection(bearer("{{ORDERS_TOKEN}}"),
    [request("Health", "{{baseUrl}}/health"), request("List", "{{baseUrl}}/orders"), request("Keys", "{{baseUrl}}/keys", { auth: key })]));
  assert.equal(cli(root, ["import", first, ...flags]).status, 0);
  assert.equal(authOf(), "bearer:ORDERS_TOKEN");
  assert.equal(plan(first).reference, null, "an import that leaves the reference alone says nothing about it");

  // Replaced: the collection's block now names the other reference.
  const replaced = plan(write(from, "replace.json", collection(key,
    [request("Health", "{{baseUrl}}/health", { auth: bearer("{{ORDERS_TOKEN}}") }), request("List", "{{baseUrl}}/orders"), request("Keys", "{{baseUrl}}/keys")])));
  assert.deepEqual(replaced.reference, { action: "replace", from: "bearer:ORDERS_TOKEN", to: "header:X-Orders-Key:ORDERS_KEY", applied: true, steps: 3, steps_without_matching_reference: 1 });
  assert.ok(replaced.said.includes("bearer:ORDERS_TOKEN") && replaced.said.includes("header:X-Orders-Key:ORDERS_KEY"), "both references are named");
  assert.match(replaced.said, /\b1 of [^\n]*\b3 step/);

  // Removed: no block on the collection, and the requests do not share one reference.
  const withoutBlock = write(from, "remove.json", collection(null, [request("Health", "{{baseUrl}}/health", { auth: bearer("{{ORDERS_TOKEN}}") }),
    request("List", "{{baseUrl}}/orders", { auth: bearer("{{ORDERS_TOKEN}}") }), request("Keys", "{{baseUrl}}/keys", { auth: key })]));
  const removed = plan(withoutBlock);
  assert.deepEqual(removed.reference, { action: "remove", from: "bearer:ORDERS_TOKEN", to: null, applied: true, steps: 3, steps_without_matching_reference: 3 });
  assert.ok(removed.said.includes("bearer:ORDERS_TOKEN"), "the reference that would go is named");
  assert.match(removed.said, /\b3 of [^\n]*\b3 step/);
  assert.equal(authOf(), "bearer:ORDERS_TOKEN", "neither preview wrote");

  // The real import says the same before it writes, and then writes what it said.
  const applied = cli(root, ["import", withoutBlock, ...flags]);
  assert.equal(applied.status, 0, applied.stderr);
  const sentence = applied.stdout.indexOf("bearer:ORDERS_TOKEN", applied.stdout.indexOf("dev (from 'Dev')"));
  assert.ok(sentence > 0 && sentence < applied.stdout.indexOf(`wrote ${STACK}/stack.json`), "the removal is said before the write");
  assert.equal(authOf(), null);

  // An environment changed by hand keeps its reference; the plan says what the flag would do.
  const edited = json(root, `${STACK}/stack.json`);
  edited.environments.dev.auth = "bearer:HAND_TOKEN";
  write(root, `${STACK}/stack.json`, `${JSON.stringify(edited, null, 2)}\n`);
  const kept = plan(first);
  assert.deepEqual(kept.reference, { action: "replace", from: "bearer:HAND_TOKEN", to: "bearer:ORDERS_TOKEN", applied: false, steps: 3, steps_without_matching_reference: 1 });
  assert.ok(kept.said.includes("bearer:HAND_TOKEN") && kept.said.includes("--replace-edited dev"));
  assert.equal(cli(root, ["import", first, ...flags]).status, 0);
  assert.equal(authOf(), "bearer:HAND_TOKEN");
  assert.equal(plan(first, "--replace-edited", "dev").reference.applied, true);
});
