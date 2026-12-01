// Postman requests with no test, through `sannr import`: each complete one
// becomes a saved request that one command sends, with the values the
// collection gave it in a private file; a collection with no test imports;
// readiness and export account for every request.
//
//   node --test --test-timeout=60000 test/import-saved-requests.test.mjs
//
// Every collection, environment and value here is synthetic and built in this
// file. Each test drives the installed command and, where a request is sent,
// a server in this process, because each claim is about what a person sees,
// what lands on disk and what goes on the wire.

import './helpers/isolated-home.mjs';
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

const CLI = resolve("bin/cli.mjs"), SERVER = resolve("server.mjs");
const SCHEMA = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "import-saved-requests-"));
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
const cleanEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("API_") && !/^(?:ORDERS|OTHER)_/.test(key))),
  NO_COLOR: "1", API_USAGE_LOG: "/dev/null", API_CONTEXT_OFF: "1", ...extra });
const cli = (root, args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", timeout: 40000, env: cleanEnv() });
// A run talks to a server in this process, so the command must not block it.
const execFileAsync = promisify(execFile);
async function cliAsync(root, args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", timeout: 40000, env: cleanEnv() });
    return { status: 0, stdout, stderr };
  } catch (error) { return { status: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }; }
}
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const json = (root, path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const text = (root, path) => readFileSync(join(root, path), "utf8");
const write = (root, name, value) => { const file = join(root, name); writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2)); return file; };
const errorCode = (result) => JSON.parse(result.stderr).error.code;
const committable = (root) => git(root, "ls-files", "--cached", "--others", "--exclude-standard").split("\n").filter(Boolean);
const everyFile = (root, folder = "") => readdirSync(join(root, folder), { withFileTypes: true }).filter((entry) => entry.name !== ".git")
  .flatMap((entry) => entry.isDirectory() ? everyFile(root, join(folder, entry.name)) : [join(folder, entry.name)]);

// Values a reader could not mistake for anything else. The credential-shaped
// one is assembled here so this file carries no such literal itself.
const shaped = () => ["sk", "live", randomUUID().replaceAll("-", "")].join("_");
const plain = (word) => `${word}-${randomUUID().slice(0, 13)}`;

const passes = { listen: "test", script: { type: "text/javascript", exec: ['pm.test("ok", function () { pm.response.to.have.status(200); });'] } };
const bearer = (value) => ({ type: "bearer", bearer: [{ key: "token", value, type: "string" }] });
const apikey = (name, value) => ({ type: "apikey", apikey: [{ key: "key", value: name, type: "string" }, { key: "value", value, type: "string" }, { key: "in", value: "header", type: "string" }] });
const item = (name, method, raw, extra = {}) => ({ name, request: { method, url: { raw }, ...extra } });
const checked = (entry) => ({ ...entry, event: [passes] });
const rawJson = (value) => ({ mode: "raw", raw: JSON.stringify(value, null, 2), options: { raw: { language: "json" } } });
const header = (key, value) => ({ key, value });
const variable = (key, value, type = "default", enabled = true) => ({ key, value, type, enabled });
const environment = (name, values) => ({ id: randomUUID(), name, values, _postman_variable_scope: "environment" });

// A loopback API that answers every request and remembers what it was sent.
async function api(t) {
  const seen = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const url = new URL(request.url, "http://loopback.invalid");
      seen.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: request.headers, body });
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true,"id":"made-1"}');
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  return { origin: `http://127.0.0.1:${server.address().port}`, seen };
}
const valuesPath = (stack, reference) => `.sannr/stacks/${stack}/local/requests/${reference}.inputs.json`;
const savedRun = async (root, stack, reference) => {
  const result = await cliAsync(root, ["saved", "run", reference, "--inputs-file", valuesPath(stack, reference)]);
  return { ...result, body: JSON.parse(result.stdout) };
};
const fillCredential = (root, stack, name, key, value) => {
  const path = join(root, ".sannr/stacks", stack, "local", `${name}.env`), body = readFileSync(path, "utf8");
  assert.match(body, new RegExp(`^${key}=$`, "m"), `${key} has an empty line to fill`);
  writeFileSync(path, body.replace(new RegExp(`^${key}=$`, "m"), `${key}=${value}`));
};
const savedReport = (root, args) => { const result = cli(root, [...args, "--json"]); assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout).report.saved_requests; };
const requestsIn = (items) => items.flatMap((entry) => Array.isArray(entry.item) ? requestsIn(entry.item) : [entry]);
const reasonOf = (report, id) => report.items.find((entry) => entry.id === id)?.reasons;

// One API as a team would keep it: a bearer credential on the collection, one
// request with a test and several without.
function ordersCollection({ literals = {}, extra = [] } = {}) {
  return { info: { name: "Orders", schema: SCHEMA }, auth: bearer("{{ORDERS_TOKEN}}"), item: [
    checked(item("Health", "GET", "{{baseUrl}}/health")),
    { name: "Admin", item: [
      item("Create order", "POST", "{{baseUrl}}/orders?notify=true&region={{region}}", {
        header: [header("Content-Type", "application/json"), header("X-Trace", literals.trace ?? "trace-a1")],
        body: rawJson({ customer: { name: literals.customer ?? "Ada", tier: 3 }, tags: ["new", "priority"], note: "{{note}}", active: true, ratio: 1.5, parent: null }) }),
      item("Get order", "GET", "{{baseUrl}}/orders/{{orderId}}/items/42"),
    ] },
    ...extra,
  ] };
}
function devEnvironment(folder, origin, { region = "eu-west", note = "handle with care", more = [] } = {}) {
  return write(folder, "dev.postman_environment.json", environment("Dev", [variable("baseUrl", `${origin}/api/v2`), variable("ORDERS_TOKEN", shaped(), "secret"),
    variable("region", region), variable("note", note), ...more]));
}

test("MIG-4-01 and MIG-4-06: a request with no test is sent by one printed command exactly as the collection wrote it, and one that lacks a value is refused by name until the value is added", async (t) => {
  const root = project(t), folder = downloads(t), server = await api(t);
  const source = write(folder, "orders.postman_collection.json", ordersCollection());
  const imported = cli(root, ["import", source, "--environment-file", devEnvironment(folder, server.origin), "--copy-plain-values"]);
  assert.equal(imported.status, 0, imported.stderr);

  // The request with a test is a suite step, as before; the two without are saved requests.
  assert.deepEqual(json(root, ".sannr/stacks/suites/orders.json").requests.map((step) => step.id), ["health"]);
  const create = "orders/admin/create-order", get = "orders/admin/get-order";
  for (const reference of [create, get]) { assert.ok(existsSync(join(root, `.sannr/requests/${reference}.json`))); assert.ok(existsSync(join(root, valuesPath("orders", reference)))); }
  assert.ok(imported.stdout.includes(`saved run ${create} --inputs-file ${valuesPath("orders", create)}`), "the report prints the one command that sends a request");
  assert.match(imported.stdout, /1 checked \(suite steps\), 2 saved to send, 0 still need work/);
  assert.match(imported.stdout, /not a test/);
  assert.equal(server.seen.length, 0, "import sends nothing");

  const token = plain("token");
  fillCredential(root, "orders", "dev", "ORDERS_TOKEN", token);
  const sent = await savedRun(root, "orders", create);
  assert.equal(sent.status, 0, sent.stdout);
  assert.equal(sent.body.status, 200);
  assert.equal(sent.body.assertions, null, "no assertion is run");
  assert.equal(sent.body.saved_request.assertions, "not_run");
  const [wire] = server.seen;
  assert.equal(wire.method, "POST");
  assert.equal(wire.path, "/api/v2/orders", "the environment's base URL has a path of its own, and the request is under it");
  assert.deepEqual(wire.query, { notify: "true", region: "eu-west" });
  assert.equal(wire.headers["x-trace"], "trace-a1");
  assert.equal(wire.headers.authorization, `Bearer ${token}`);
  // The engine sends this header for a JSON body itself, so the saved request does not bind it.
  assert.equal(wire.headers["content-type"], "application/json");
  assert.deepEqual(Object.keys(json(root, `.sannr/requests/${create}.json`).request.bindings.headers), ["X-Trace"]);
  assert.deepEqual(JSON.parse(wire.body), { customer: { name: "Ada", tier: 3 }, tags: ["new", "priority"], note: "handle with care", active: true, ratio: 1.5, parent: null });

  // Nothing defines {{orderId}}: the request is written with an input that has no value.
  assert.match(imported.stdout, /get-order: created; 1 of 2 input\(s\) have no value yet: orderId/);
  const refused = await savedRun(root, "orders", get);
  assert.equal(refused.status, 2);
  assert.equal(refused.body.error.code, "SAVED_INPUT_MISSING");
  assert.equal(refused.body.error.details.input, "orderId");
  assert.equal(server.seen.length, 1, "a refused run sends nothing");
  const file = join(root, valuesPath("orders", get));
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), orderId: "A7 b" }));
  const after = await savedRun(root, "orders", get);
  assert.equal(after.status, 0, after.stdout);
  assert.equal(server.seen[1].method, "GET");
  assert.equal(server.seen[1].path, "/api/v2/orders/A7%20b/items/42");
});

test("MIG-4-02: the saved request holds no value, its values file is private, and no variable or secret-shaped value reaches a committed file, an output or the export", (t) => {
  const root = project(t), folder = downloads(t);
  const literal = { trace: plain("trace"), customer: plain("customer"), session: plain("session") };
  const value = { region: plain("region"), tenant: plain("tenant"), shaped: shaped() };
  const collection = ordersCollection({ literals: literal, extra: [
    item("Tenant report", "POST", "{{baseUrl}}/tenants/{{tenantId}}/report", { header: [header("X-Tag", "{{traceTag}}")], body: rawJson({ session_note: literal.session, otp_code: 48291337, region: "{{region}}" }) }),
  ] });
  const source = write(folder, "orders.postman_collection.json", collection);
  const environmentFile = devEnvironment(folder, "http://127.0.0.1:4010", { region: value.region, more: [variable("tenantId", value.tenant, "secret"), variable("traceTag", value.shaped)] });
  const token = JSON.parse(readFileSync(environmentFile, "utf8")).values.find((entry) => entry.key === "ORDERS_TOKEN").value;
  const flags = ["import", source, "--environment-file", environmentFile, "--copy-plain-values"];
  const outputs = [cli(root, [...flags, "--dry-run"]), cli(root, flags), cli(root, ["import", "readiness"]), cli(root, ["import", "readiness", "--json"]),
    cli(root, ["export", "postman", "--suite", "orders", "--out", "back.json"]), cli(root, ["export", "postman", "--suite", "orders", "--dry-run", "--json"])];
  for (const result of outputs) assert.equal(result.status, 0, result.stderr);
  const machine = cli(root, [...flags, "--json"]);
  const printed = outputs.map((result) => result.stdout + result.stderr).join("\n");

  // A variable's value, whatever its type, and a secret-shaped value: in no
  // file Git would add, no output and no exported file.
  const files = committable(root);
  assert.ok(files.includes("back.json") && files.some((file) => file.startsWith(".sannr/requests/")));
  for (const secret of [value.region, value.tenant, value.shaped, token]) {
    for (const file of files) assert.ok(!text(root, file).includes(secret), `${file} holds no value of a variable`);
    assert.ok(!printed.includes(secret) && !machine.stdout.includes(secret), "no output prints a value of a variable");
  }
  // The secret-typed and the secret-shaped value are in no file at all, private ones included.
  for (const secret of [value.tenant, value.shaped, token]) for (const file of everyFile(root)) assert.ok(!text(root, file).includes(secret), `${file} does not hold it`);

  // A literal the collection wrote is an input: the document holds none, and
  // neither does the report. It is in the private values file. (The todo
  // file and the export of it hold the request as the collection wrote it,
  // literals included, as they did before saved requests existed.)
  const documents = files.filter((file) => file.startsWith(".sannr/requests/")).map((file) => text(root, file)).join("\n");
  for (const written of Object.values(literal)) {
    assert.ok(!documents.includes(written), "a saved request holds no literal");
    assert.ok(!printed.includes(written) && !JSON.stringify(JSON.parse(machine.stdout).report).includes(written), "no report prints a literal");
  }
  const create = valuesPath("orders", "orders/admin/create-order"), report = valuesPath("orders", "orders/tenant-report");
  assert.equal(json(root, create).headers_X_Trace, literal.trace);
  assert.equal(json(root, create).body_customer_name, literal.customer);
  assert.equal(json(root, create).region, value.region, "a plain value is copied only into the private file, and only when asked");
  // A field named like a credential, text or number, keeps no value anywhere this change writes; neither does a secret-typed variable.
  assert.deepEqual(Object.keys(json(root, report)), ["region"]);
  const declared = json(root, ".sannr/requests/orders/tenant-report.json").inputs;
  assert.equal(declared.body_session_note.sensitive, true);
  assert.deepEqual(declared.body_otp_code, { type: "integer" });

  // A values file is written only where Git would keep it private: with one
  // already tracked at its path, the import refuses before it writes anything.
  const tracked = project(t), at = valuesPath("orders", "orders/admin/get-order");
  execFileSync("mkdir", ["-p", join(tracked, at, "..")]);
  write(tracked, at, "{}");
  git(tracked, "add", "--force", "--", at);
  const refused = cli(tracked, flags);
  assert.equal(errorCode(refused), "IMPORT_LOCAL_FILE_NOT_PRIVATE");
  assert.ok(!existsSync(join(tracked, ".sannr/stacks/orders/stack.json")) && !existsSync(join(tracked, ".sannr/requests")), "nothing else was written");

  for (const file of [create, report]) {
    assert.ok(!files.includes(file), "Git would not add a values file");
    assert.equal(spawnSync("git", ["check-ignore", "--quiet", "--", file], { cwd: root }).status, 0, "Git ignores it");
    if (process.platform !== "win32") {
      assert.equal(statSync(join(root, file)).mode & 0o777, 0o600);
      assert.equal(statSync(join(root, ".sannr/stacks/orders/local/requests")).mode & 0o777, 0o700);
    }
  }
});

test("MIG-4-03 and MIG-4-04: a collection with no test and a host spelled out imports under a named environment, its requests can be sent, and the other host's request is named", async (t) => {
  const root = project(t), folder = downloads(t), server = await api(t);
  const other = "http://127.0.0.1:9";
  const source = write(folder, "catalog.postman_collection.json", { info: { name: "Catalog", schema: SCHEMA }, item: [
    item("List items", "GET", `${server.origin}/v1/items?page=2`), item("Get item", "GET", `${server.origin}/v1/items/42`), item("Mirror status", "GET", `${other}/status`),
    item("Templated", "GET", "{{baseUrl}}/v1/extra") ] });

  // With no environment named, it is the refusal it always was.
  const bare = cli(root, ["import", source]);
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /SUITE_EMPTY/);
  assert.ok(!existsSync(join(root, ".sannr/stacks/catalog")) && !existsSync(join(root, ".sannr/requests")));
  rmSync(join(root, ".sannr"), { recursive: true, force: true });

  const imported = cli(root, ["import", source, "--environment-name", "Dev"]);
  assert.equal(imported.status, 0, imported.stderr);
  const stack = json(root, ".sannr/stacks/catalog/stack.json");
  assert.equal(stack.environments.dev.baseUrl, server.origin, "the host most requests name is the base URL");
  assert.equal(stack.environments.dev.production, undefined, "a loopback host is not production");
  const suites = readdirSync(join(root, ".sannr/stacks/suites")).sort();
  assert.deepEqual(suites, ["catalog.environment-facts.json", "catalog.provenance.json", "catalog.todo.json"], "no suite file and no losses file");
  assert.ok(!(imported.stdout + imported.stderr).includes("SUITE_EMPTY"), "and it is not reported as an empty suite");
  assert.match(imported.stdout, /no suite file/);
  assert.ok(!cli(root, ["suite", "list"]).stdout.includes("catalog"));
  assert.equal(cli(root, ["suite", "run", "catalog"]).status !== 0, true, "there is no suite to run");

  const report = savedReport(root, ["import", source, "--environment-name", "Dev"]);
  assert.deepEqual(report.counts, { checked: 0, saved: 2, needs_work: 2, complete_unchecked: 3 });
  assert.deepEqual(reasonOf(report, "mirror-status"), ["IMPORT_REQUEST_OTHER_ORIGIN"]);
  // Where a collection spells out several hosts, a request that names none is not complete.
  assert.deepEqual(reasonOf(report, "templated"), ["IMPORT_REQUEST_HOST_VARIABLE"]);
  assert.ok(!existsSync(join(root, ".sannr/requests/catalog/mirror-status.json")));
  assert.match(imported.stdout, /mirror-status: it goes to a host other than the environment's base URL/);

  const readiness = JSON.parse(cli(root, ["import", "readiness", "--suite", "catalog", "--json"]).stdout);
  assert.equal(readiness.saved_requests.total, 2);
  assert.equal(readiness.saved_requests.ready, 2);
  const exported = cli(root, ["export", "postman", "--suite", "catalog", "--out", "catalog.json"]);
  assert.equal(exported.status, 0, exported.stderr);
  assert.deepEqual(requestsIn(json(root, "catalog.json").item).map((entry) => entry.name), ["list-items", "get-item", "mirror-status"]);
  assert.ok(JSON.parse(cli(root, ["export", "postman", "--suite", "catalog", "--dry-run", "--json"]).stdout).report.collection_losses.some((entry) => entry.reason.includes("templated")));

  for (const reference of ["catalog/list-items", "catalog/get-item"]) assert.equal((await savedRun(root, "catalog", reference)).status, 0);
  assert.deepEqual(server.seen.map((entry) => [entry.method, entry.path, entry.query]), [["GET", "/v1/items", { page: "2" }], ["GET", "/v1/items/42", {}]]);

  // A saved request a person renamed is left where they put it.
  assert.equal(cli(root, ["saved", "rename", "catalog/get-item", "--folder", "mine", "--name", "item"]).status, 0);
  const renamed = savedReport(root, ["import", source, "--environment-name", "Dev"]).items.find((entry) => entry.id === "get-item");
  assert.deepEqual([renamed.reference, renamed.action, renamed.reasons], ["mine/item", "kept", ["SAVED_REQUEST_IDENTITY_EXISTS"]]);

  // MIG-2's production rule holds for a named environment: one that reads as
  // production is protected, and not confirmed until the person says.
  const live = project(t);
  const hosted = write(folder, "hosted.postman_collection.json", { info: { name: "Hosted", schema: SCHEMA }, item: [item("List", "GET", "https://api.catalog.example.net/v1/items")] });
  const guarded = cli(live, ["import", hosted, "--environment-name", "live"]);
  assert.equal(guarded.status, 0, guarded.stderr);
  assert.match(guarded.stdout, /Marked production and not confirmed/);
  assert.equal(json(live, ".sannr/stacks/hosted/stack.json").environments.live.production, true);
  assert.equal(cli(live, ["import", hosted, "--environment-name", "live", "--not-production", "live"]).status, 0);
  assert.equal(Boolean(json(live, ".sannr/stacks/hosted/stack.json").environments.live.production), false);

  // The name stands in for a file, so it is not given beside one; and a request is bound only to an environment the stack would hold.
  assert.equal(errorCode(cli(live, ["import", hosted, "--environment-name", "live", "--environment-file", devEnvironment(folder, server.origin)])), "IMPORT_ENVIRONMENT_FLAGS_CONFLICT");
  assert.equal(errorCode(cli(live, ["import", hosted, "--environment-name", "live", "--requests-environment", "staging"])), "IMPORT_REQUESTS_ENVIRONMENT_UNKNOWN");
});

test("MIG-4-05: with no environment named an import writes what it wrote before, and says how many requests it could save and with which flags", (t) => {
  const root = project(t), folder = downloads(t);
  const source = write(folder, "orders.postman_collection.json", ordersCollection());
  const imported = cli(root, ["import", source]);
  assert.equal(imported.status, 0, imported.stderr);
  assert.deepEqual(readdirSync(join(root, ".sannr/stacks/suites")).sort(), ["orders.json", "orders.provenance.json", "orders.todo.json"]);
  assert.ok(!existsSync(join(root, ".sannr/requests")), "no saved request without an environment");
  assert.ok(!existsSync(join(root, ".sannr/stacks/orders")), "and no stack");
  assert.match(imported.stdout, /2 request\(s\) are complete and have no check/);
  assert.ok(imported.stdout.includes("--environment-file") && imported.stdout.includes("--environment-name"));
  const report = savedReport(root, ["import", source]);
  assert.deepEqual(report.counts, { checked: 1, saved: 0, needs_work: 2, complete_unchecked: 2 });
  assert.deepEqual(report.environment_flags, ["--environment-file", "--environment-name"]);
  assert.deepEqual(reasonOf(report, "admin/get-order"), ["IMPORT_REQUEST_NO_ENVIRONMENT"]);
});

test("MIG-4-07: a request that cannot be a saved request stays in the todo file with its reason, and every one that was written reads as valid", async (t) => {
  const root = project(t), folder = downloads(t), server = await api(t);
  const wide = Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`field_${index}`, index]));
  const collection = { info: { name: "Orders", schema: SCHEMA }, auth: bearer("{{ORDERS_TOKEN}}"), item: [
    checked(item("Health", "GET", "{{baseUrl}}/health")),
    item("Fine", "GET", "{{baseUrl}}/orders"),
    item("Other key", "GET", "{{baseUrl}}/partners", { auth: apikey("X-Other-Key", "{{OTHER_KEY}}") }),
    item("Public", "GET", "{{baseUrl}}/public", { auth: { type: "noauth" } }),
    item("Text body", "POST", "{{baseUrl}}/notes", { body: { mode: "raw", raw: "plain words, not JSON" } }),
    item("Transport header", "GET", "{{baseUrl}}/stream", { header: [header("Connection", "keep-alive")] }),
    item("Many fields", "POST", "{{baseUrl}}/wide", { body: rawJson(wide) }),
    item("Odd segment", "GET", "{{baseUrl}}/orders/a:b"),
    item("Path variable", "GET", "{{baseUrl}}/orders/:orderId"),
    item("No host", "GET", "/orders/local"),
  ] };
  const source = write(folder, "orders.postman_collection.json", collection);
  const flags = ["import", source, "--environment-file", devEnvironment(folder, server.origin)];
  const imported = cli(root, flags);
  assert.equal(imported.status, 0, imported.stderr);
  const report = savedReport(root, flags);
  const expected = { "other-key": "IMPORT_REQUEST_REFERENCE_MISMATCH", public: "IMPORT_REQUEST_NO_AUTH_BESIDE_REFERENCE", "text-body": "IMPORT_REQUEST_BODY_UNSUPPORTED",
    "transport-header": "SAVED_HEADER_REFUSED", "many-fields": "SAVED_REQUEST_LIMIT", "odd-segment": "IMPORT_REQUEST_PATH_NOT_REPRODUCIBLE",
    "no-host": "IMPORT_REQUEST_HOST_UNKNOWN" };
  const todo = json(root, ".sannr/stacks/suites/orders.todo.json").map((entry) => entry.id);
  for (const [id, code] of Object.entries(expected)) {
    assert.deepEqual(reasonOf(report, id), [code]);
    assert.ok(todo.includes(id), `${id} is still in the todo file`);
    assert.ok(!existsSync(join(root, `.sannr/requests/orders/${id}.json`)), `${id} is not written`);
    assert.ok(imported.stdout.includes(`(${code})`), "the printed report gives the reason");
  }
  assert.match(imported.stdout, /an environment holds one reference/);
  // "No host" is not a complete request: the collection does not tie it to
  // the base URL, so more than a check or a value is missing.
  assert.deepEqual(report.counts, { checked: 1, saved: 2, needs_work: 7, complete_unchecked: 7 });
  // A Postman path variable with no value is a path input of that name.
  assert.equal(json(root, ".sannr/requests/orders/path-variable.json").request.path, "/orders/{orderId}");
  const shown = JSON.parse(cli(root, ["saved", "show", "orders/fine"]).stdout);
  assert.equal(shown.readiness.state, "inputs_required", "the written request is one the product reads as valid");

  // A stack with a contract: a request is saved as the operation the contract
  // declares, and one the contract does not declare is refused by the
  // product's own check.
  const bound = project(t);
  write(bound, "catalog.openapi.json", { openapi: "3.0.3", info: { title: "Catalog", version: "1" }, paths: {
    "/items/{itemId}": { get: { parameters: [{ name: "itemId", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" } } } } } });
  const added = cli(bound, ["stack", "add", "catalog", "--base-url", server.origin, "--contract", "catalog.openapi.json", "--env", "dev"]);
  assert.equal(added.status, 0, added.stderr + added.stdout);
  const catalog = write(folder, "catalog.postman_collection.json", { info: { name: "Catalog", schema: SCHEMA }, item: [
    item("Get item", "GET", `${server.origin}/items/77`), item("Undeclared", "GET", `${server.origin}/reports`), item("Other item", "GET", `${server.origin}/items/88`) ] });
  // A file no import wrote is already where one request would go: it is somebody's, and stays.
  execFileSync("mkdir", ["-p", join(bound, ".sannr/requests/catalog")]);
  write(bound, ".sannr/requests/catalog/other-item.json", "{}");
  const second = ["import", catalog, "--stack", "catalog", "--environment-name", "dev"];
  assert.equal(cli(bound, second).status, 0);
  assert.deepEqual(reasonOf(savedReport(bound, second), "undeclared"), ["SAVED_OPERATION_NOT_DECLARED"]);
  const foreign = savedReport(bound, second).items.find((entry) => entry.id === "other-item");
  assert.deepEqual([foreign.outcome, foreign.reasons], ["needs-work", ["IMPORT_REQUEST_KEPT"]]);
  assert.equal(text(bound, ".sannr/requests/catalog/other-item.json"), "{}");
  assert.equal(json(bound, ".sannr/requests/catalog/get-item.json").request.path, "/items/{itemId}");
  assert.equal((await savedRun(bound, "catalog", "catalog/get-item")).status, 0);
  assert.equal(server.seen.at(-1).path, "/items/77");

  // The listing reads 500 files. With 499 there already, the first request
  // in the collection's order is written and the next is named.
  const full = project(t);
  execFileSync("mkdir", ["-p", join(full, ".sannr/requests/filler")]);
  for (let index = 0; index < 499; index++) write(full, `.sannr/requests/filler/f${index}.json`, "{}");
  const pair = write(folder, "pair.postman_collection.json", { info: { name: "Pair", schema: SCHEMA }, item: [item("First", "GET", `${server.origin}/first`), item("Second", "GET", `${server.origin}/second`)] });
  const limited = savedReport(full, ["import", pair, "--environment-name", "dev"]);
  assert.deepEqual(limited.items.map((entry) => [entry.id, entry.outcome, entry.reasons]), [["first", "saved", []], ["second", "needs-work", ["IMPORT_REQUEST_LISTING_LIMIT"]]]);
});

test("a request whose raw body is empty has no body: it is a step or a saved request like one written without a body, and it is sent with none; a raw body of white space or of words is still left for a person", async (t) => {
  const root = project(t), folder = downloads(t), server = await api(t);
  // What Postman writes for a request that sends no body, with and without
  // the JSON language option, and a raw body with no text field at all.
  const empty = { mode: "raw", raw: "" };
  const source = write(folder, "orders.postman_collection.json", { info: { name: "Orders", schema: SCHEMA }, item: [
    checked(item("Health", "GET", `${server.origin}/health`, { body: empty })),
    item("List", "GET", `${server.origin}/orders`, { body: { ...empty, options: { raw: { language: "json" } } } }),
    item("Close", "POST", `${server.origin}/orders/close`, { body: { mode: "raw" } }),
    item("Plain", "GET", `${server.origin}/plain`),
    item("White space", "POST", `${server.origin}/notes`, { body: { mode: "raw", raw: " \n" } }),
    item("Words", "POST", `${server.origin}/notes`, { body: { mode: "raw", raw: "plain words, not JSON" } }),
  ] });
  const flags = ["import", source, "--environment-name", "dev"];
  assert.equal(cli(root, flags).status, 0);
  const report = savedReport(root, flags);
  assert.deepEqual(json(root, ".sannr/stacks/suites/orders.json").requests.map((step) => [step.id, Object.hasOwn(step, "body")]), [["health", false]]);
  assert.deepEqual(report.items.map((entry) => [entry.id, entry.outcome, entry.reasons]), [["list", "saved", []], ["close", "saved", []], ["plain", "saved", []],
    ["white-space", "needs-work", ["IMPORT_REQUEST_BODY_UNSUPPORTED"]], ["words", "needs-work", ["IMPORT_REQUEST_BODY_UNSUPPORTED"]]]);
  // The saved request is the one a request written without a body gives.
  const shape = (reference) => { const { request } = json(root, `.sannr/requests/orders/${reference}.json`); return Object.keys(request).filter((key) => key !== "method" && key !== "path").sort(); };
  assert.deepEqual(shape("list"), shape("plain"));

  // Each is sent as written, with no body.
  assert.equal((await cliAsync(root, ["suite", "run", "orders", "--json"])).status, 0);
  for (const reference of ["orders/list", "orders/close"]) assert.equal((await savedRun(root, "orders", reference)).status, 0);
  assert.deepEqual(server.seen.map((request) => [request.method, request.path, request.body]), [["GET", "/health", ""], ["GET", "/orders", ""], ["POST", "/orders/close", ""]]);
});

test("MIG-5-00: a Postman path variable is sent as its value, as the variable it names, or not at all until it has a value; never as :name", async (t) => {
  const root = project(t), folder = downloads(t), server = await api(t);
  const pathVariable = (name, raw, value) => checked({ name, request: { method: "GET", url: { raw, ...(value === undefined ? {} : { variable: [{ key: "orderId", value }] }) } } });
  const source = write(folder, "orders.postman_collection.json", { info: { name: "Orders", schema: SCHEMA }, item: [
    pathVariable("Literal", "{{baseUrl}}/orders/:orderId", "o-17"),
    pathVariable("By variable", "{{baseUrl}}/orders/:orderId/items?expand=1", "{{orderRef}}"),
    pathVariable("No value", "{{baseUrl}}/orders/:orderId/notes"),
    pathVariable("Odd value", "{{baseUrl}}/orders/:orderId/audit", "a b"),
  ] });
  // The environment happens to define a variable called orderId. A path
  // variable of that name with no value of its own is not that variable.
  const environmentFile = write(folder, "dev.postman_environment.json", environment("Dev", [variable("baseUrl", server.origin), variable("orderRef", ""), variable("orderId", "from-the-environment")]));
  const flags = ["import", source, "--environment-file", environmentFile];
  const imported = cli(root, flags);
  assert.equal(imported.status, 0, imported.stderr);

  const steps = json(root, ".sannr/stacks/suites/orders.json").requests;
  assert.deepEqual(steps.map((step) => [step.id, step.path]), [["literal", "/orders/o-17"], ["by-variable", "/orders/{orderRef}/items"]]);
  // With no value the request waits for one: it is not a step, and it is a saved request with a path input of that name.
  const report = savedReport(root, flags);
  assert.equal(report.items.find((entry) => entry.id === "no-value").outcome, "saved");
  assert.deepEqual(json(root, ".sannr/requests/orders/no-value.json").request.bindings.path, { orderId: { $input: "orderId" } });
  // A value that would have to be encoded is not guessed at.
  assert.deepEqual(reasonOf(report, "odd-value"), ["IMPORT_REQUEST_URL_UNSUPPORTED"]);

  const local = join(root, ".sannr/stacks/orders/local/dev.env");
  writeFileSync(local, readFileSync(local, "utf8").replace(/^orderRef=$/m, "orderRef=ref-9"));
  const run = await cliAsync(root, ["suite", "run", "orders", "--env", "dev"]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const refused = await savedRun(root, "orders", "orders/no-value");
  assert.equal(refused.body.error.code, "SAVED_INPUT_MISSING");
  write(root, valuesPath("orders", "orders/no-value"), JSON.stringify({ orderId: "o-42" }));
  assert.equal((await savedRun(root, "orders", "orders/no-value")).status, 0);
  assert.deepEqual(server.seen.map((entry) => entry.path), ["/orders/o-17", "/orders/ref-9/items", "/orders/o-42/notes"]);
  // Nothing written and nothing sent holds the `:name` form.
  for (const file of committable(root)) assert.ok(!text(root, file).includes(":orderId"), `${file} holds no path variable`);
});

test("MIG-Q36: a request the collection gives no credential is named when it will carry the environment's, and what is sent does not change", async (t) => {
  const root = project(t), folder = downloads(t), server = await api(t);
  // No auth block on the collection. One request has a block of its own, so
  // the environment holds that reference; the other two have none at all.
  const source = write(folder, "orders.postman_collection.json", { info: { name: "Orders", schema: SCHEMA }, item: [
    checked(item("Private", "GET", "{{baseUrl}}/private", { auth: bearer("{{ORDERS_TOKEN}}") })),
    checked(item("Open check", "GET", "{{baseUrl}}/open-check")),
    item("Open", "GET", "{{baseUrl}}/open"),
    item("Stated open", "GET", "{{baseUrl}}/stated-open", { auth: { type: "noauth" } }),
  ] });
  const flags = ["import", source, "--environment-file", devEnvironment(folder, server.origin)];
  const imported = cli(root, flags);
  assert.equal(imported.status, 0, imported.stderr);
  const carried = savedReport(root, flags).credential_not_in_collection;
  assert.deepEqual(carried, { saved_requests: ["open"], steps: ["open-check"], environments: ["dev"] });
  assert.match(imported.stdout, /will be sent with that credential, where Postman sends them with none/);
  assert.ok(imported.stdout.includes("saved request(s): open") && imported.stdout.includes("suite step(s): open-check"));
  // Saying it changes nothing about what goes out.
  const token = plain("token");
  fillCredential(root, "orders", "dev", "ORDERS_TOKEN", token);
  assert.equal((await savedRun(root, "orders", "orders/open")).status, 0);
  assert.equal(server.seen.at(-1).headers.authorization, `Bearer ${token}`);
  // A collection that gives every request a credential, or says "No Auth", is not named.
  const stated = project(t);
  assert.equal(savedReport(stated, ["import", write(folder, "all.postman_collection.json", ordersCollection()), "--environment-file", devEnvironment(folder, server.origin)]).credential_not_in_collection, undefined);
});

test("MIG-4-08: importing again changes nothing, keeps a saved request a person edited, and in a values file keeps an edited value, adds a new name and drops one no longer declared", (t) => {
  const root = project(t), folder = downloads(t);
  const collection = ordersCollection();
  const source = write(folder, "orders.postman_collection.json", collection);
  const flags = ["import", source, "--environment-file", devEnvironment(folder, "http://127.0.0.1:4010"), "--copy-plain-values"];
  assert.equal(cli(root, flags).status, 0);
  const snapshot = () => Object.fromEntries(everyFile(root).filter((file) => !file.includes("evidence")).map((file) => [file, text(root, file)]));
  const first = snapshot();
  const again = cli(root, flags);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(snapshot(), first, "the same source and flags leave every file byte for byte");
  assert.match(again.stdout, /create-order: unchanged/);
  assert.match(again.stdout, /get-order: unchanged/);

  // A person edits one document and one values file. Then the collection changes:
  // the request gains a query parameter and loses a header.
  const get = ".sannr/requests/orders/admin/get-order.json", edited = json(root, get);
  edited.inputs.orderId.sensitive = true;
  write(root, get, `${JSON.stringify(edited, null, 2)}\n`);
  const values = valuesPath("orders", "orders/admin/create-order");
  write(root, values, JSON.stringify({ ...json(root, values), body_customer_name: "changed by hand" }));
  const create = collection.item[1].item[0].request;
  create.url.raw = "{{baseUrl}}/orders?notify=true&region={{region}}&dry=1";
  create.header = create.header.filter((entry) => entry.key !== "X-Trace");
  write(folder, "orders.postman_collection.json", collection);

  const changed = cli(root, flags);
  assert.equal(changed.status, 0, changed.stderr);
  assert.match(changed.stdout, /create-order: updated/);
  assert.match(changed.stdout, /get-order: left as it is; it was changed since the import that wrote it/);
  assert.ok(changed.stdout.includes("saved delete orders/admin/get-order"), "the next step is printed");
  assert.deepEqual(json(root, get), edited, "the edited document is not overwritten");
  const after = json(root, values);
  assert.equal(after.body_customer_name, "changed by hand", "a value already there is never rewritten");
  assert.equal(after.query_dry, "1", "a newly declared name arrives");
  assert.ok(!Object.hasOwn(after, "headers_X_Trace"), "a name no longer declared goes, because a run refuses it");

  // The same suite imported for another stack would need another identity at
  // the same reference; the saved request already there is not overwritten.
  const elsewhere = savedReport(root, [...flags, "--stack", "second"]);
  assert.deepEqual(reasonOf(elsewhere, "admin/create-order"), ["SAVED_REQUEST_IDENTITY_MISMATCH"]);

  // The request gains a test and becomes a step: its saved request is kept and named, never deleted.
  collection.item[1].item[0].event = [passes];
  write(folder, "orders.postman_collection.json", collection);
  const stepped = cli(root, flags);
  assert.equal(stepped.status, 0, stepped.stderr);
  assert.ok(json(root, ".sannr/stacks/suites/orders.json").requests.some((step) => step.id === "admin/create-order"));
  assert.ok(existsSync(join(root, ".sannr/requests/orders/admin/create-order.json")), "import deletes no saved request");
  assert.match(stepped.stdout, /orders\/admin\/create-order was written by an earlier import and is kept: its request now has a check and is a suite step/);
  assert.ok(stepped.stdout.includes("saved delete orders/admin/create-order"));
});

test("MIG-4-09: readiness counts the saved requests and names their missing inputs, and agrees with the run about a step under the environment's reference, another reference and none", async (t) => {
  const root = project(t), folder = downloads(t), server = await api(t);
  const collection = { info: { name: "Orders", schema: SCHEMA }, auth: bearer("{{ORDERS_TOKEN}}"), item: [
    checked(item("Inherits", "GET", "{{baseUrl}}/orders")),
    checked(item("Own key", "GET", "{{baseUrl}}/partners", { auth: apikey("X-Other-Key", "{{OTHER_KEY}}") })),
    checked(item("No auth", "GET", "{{baseUrl}}/public", { auth: { type: "noauth" } })),
    item("Ready", "GET", "{{baseUrl}}/ready?page=1"),
    item("Waiting", "GET", "{{baseUrl}}/orders/{{orderId}}"),
  ] };
  const source = write(folder, "orders.postman_collection.json", collection);
  assert.equal(cli(root, ["import", source, "--environment-file", devEnvironment(folder, server.origin)]).status, 0);
  fillCredential(root, "orders", "dev", "ORDERS_TOKEN", plain("token"));
  fillCredential(root, "orders", "dev", "OTHER_KEY", plain("key"));

  const readiness = JSON.parse(cli(root, ["import", "readiness", "--json"]).stdout), dev = readiness.environments.find((entry) => entry.name === "dev");
  assert.deepEqual(dev.requests.blocked.map((entry) => entry.id).sort(), ["no-auth", "own-key"], "only the step under the environment's own reference is ready");
  assert.equal(dev.requests.ready, 1);
  const run = await cliAsync(root, ["suite", "run", "orders", "--env", "dev", "--json"]);
  const outcome = Object.fromEntries(JSON.parse(run.stdout).suites[0].steps.map((entry) => [entry.id, entry.error?.code ?? (entry.ok ? "sent" : "failed")]));
  assert.deepEqual(outcome, { inherits: "sent", "own-key": "IMPORTED_AUTH_BINDING_REQUIRED", "no-auth": "IMPORTED_AUTH_ABSENCE_REQUIRED" }, "the run refuses exactly the two readiness names");
  assert.deepEqual(server.seen.map((entry) => entry.path), ["/api/v2/orders"]);

  assert.equal(readiness.saved_requests.total, 2);
  assert.equal(readiness.saved_requests.ready, 1);
  const waiting = readiness.saved_requests.items.find((entry) => entry.reference === "orders/waiting");
  assert.equal(waiting.state, "not-ready");
  assert.deepEqual(waiting.inputs.missing, ["orderId"]);
  const printed = cli(root, ["import", "readiness"]).stdout;
  assert.match(printed, /Saved requests of this import: 1 of 2 ready to send/);
  assert.match(printed, /orders\/waiting: missing input orderId/);
  assert.match(printed, /no-auth is marked as sending no credential/);

  // A saved request that no longer validates is named with its code.
  const ready = ".sannr/requests/orders/ready.json", broken = json(root, ready);
  broken.credentials = [];
  write(root, ready, `${JSON.stringify(broken, null, 2)}\n`);
  const later = JSON.parse(cli(root, ["import", "readiness", "--json"]).stdout).saved_requests.items.find((entry) => entry.reference === "orders/ready");
  assert.deepEqual([later.state, later.code], ["invalid", "SAVED_CREDENTIAL_SCOPE_MISMATCH"]);
});

// One collection for the way back: checked and unchecked requests in two
// folders, a request with a credential of its own, and one the importer
// cannot convert.
const roundTripCollection = () => ({ info: { name: "Orders", schema: SCHEMA }, auth: bearer("{{ORDERS_TOKEN}}"), item: [
  item("List regions", "GET", "{{baseUrl}}/regions?size=10"),
  checked(item("Health", "GET", "{{baseUrl}}/health")),
  { name: "Admin", item: [
    item("Create order", "POST", "{{baseUrl}}/orders?region={{region}}", { header: [header("X-Trace", "trace-a1")], body: rawJson({ customer: { name: "Ada", tier: 3 }, tags: ["new"], note: "{{note}}" }) }),
    checked(item("Count orders", "GET", "{{baseUrl}}/orders/count")),
    item("Get order", "GET", "{{baseUrl}}/orders/{{orderId}}"),
    item("Upload", "POST", "{{baseUrl}}/upload", { body: { mode: "formdata", formdata: [{ key: "file", type: "file", src: "report.pdf" }] } }),
  ] },
  item("Partner ping", "GET", "{{baseUrl}}/partners/ping", { auth: apikey("X-Other-Key", "{{OTHER_KEY}}") }),
] });

test("MIG-4-10: the exported collection holds every complete request in the collection's order, with or without a test, and names the one it leaves out", (t) => {
  const root = project(t), folder = downloads(t);
  const source = write(folder, "orders.postman_collection.json", roundTripCollection());
  assert.equal(cli(root, ["import", source, "--environment-file", devEnvironment(folder, "http://127.0.0.1:4010")]).status, 0);
  const exported = cli(root, ["export", "postman", "--suite", "orders", "--out", "back.json", "--json"]);
  assert.equal(exported.status, 0, exported.stderr);
  const { report } = JSON.parse(exported.stdout), collection = json(root, "back.json");
  assert.equal(collection.info.schema, SCHEMA);
  const written = requestsIn(collection.item);
  assert.deepEqual(written.map((entry) => entry.name), ["list-regions", "health", "create-order", "count-orders", "get-order", "partner-ping"]);
  assert.deepEqual(collection.item.map((entry) => entry.name), ["list-regions", "health", "admin", "partner-ping"], "folders and their order are the collection's");
  for (const entry of written) {
    assert.equal(typeof entry.request.method, "string"); assert.equal(typeof entry.request.url.raw, "string");
    assert.ok(entry.request.url.host.every((part) => typeof part === "string") && entry.request.url.path.every((part) => typeof part === "string"));
    assert.ok(Array.isArray(entry.request.header) && Array.isArray(entry.response));
  }
  assert.deepEqual(written.filter((entry) => entry.event).map((entry) => entry.name), ["health", "count-orders"], "a request with no check is written with no test");
  assert.equal(written.find((entry) => entry.name === "get-order").request.url.raw, "{{baseUrl}}/orders/{{orderId}}");
  assert.ok(!collection.variable.some((entry) => entry.key === "orderId"), "a name nothing defines is not declared, so it comes back as it was");
  assert.deepEqual(report.items.find((entry) => entry.id === "admin/get-order"), { id: "admin/get-order", status: "written", check: "none", losses: [] });
  assert.equal(written.find((entry) => entry.name === "partner-ping").request.auth.type, "apikey", "a request under another reference carries its own block");
  assert.equal(collection.auth.type, "bearer");

  assert.equal(report.counts.written, 6);
  assert.equal(report.counts.without_a_check, 4);
  const loss = report.collection_losses.find((entry) => entry.what.includes("orders.todo.json"));
  assert.ok(loss, "the request left out is named with the todo file");
  assert.equal(loss.what, "1 request(s) in orders.todo.json");
  assert.ok(loss.reason.includes("admin/upload"));

  // An entry of the todo file changed by hand is no longer what the import vouched for.
  const todo = json(root, ".sannr/stacks/suites/orders.todo.json");
  todo.find((entry) => entry.id === "admin/get-order").path = "/elsewhere";
  write(root, ".sannr/stacks/suites/orders.todo.json", `${JSON.stringify(todo, null, 2)}\n`);
  const second = JSON.parse(cli(root, ["export", "postman", "--suite", "orders", "--dry-run", "--json"]).stdout).report;
  assert.equal(second.counts.written, 5);
  assert.ok(second.collection_losses.some((entry) => entry.reason.includes("changed since the import") && entry.reason.includes("admin/get-order")));
});

test("MIG-4-11: import, export and import again, into a fresh project and over the original, give the same steps, todo file, saved requests and environments, and both projects send the same requests", async (t) => {
  const origin = project(t), fresh = project(t), folder = downloads(t), server = await api(t);
  const source = write(folder, "orders.postman_collection.json", roundTripCollection());
  const flags = ["--environment-file", devEnvironment(folder, server.origin), "--copy-plain-values"];
  assert.equal(cli(origin, ["import", source, ...flags]).status, 0);
  const exported = cli(origin, ["export", "postman", "--suite", "orders", "--out", join(folder, "back.json"), "--allow-outside-project"]);
  assert.equal(exported.status, 0, exported.stderr);
  const requests = (root) => Object.fromEntries(everyFile(root, ".sannr/requests").map((file) => [file, text(root, file)]));
  const state = (root) => ({ steps: json(root, ".sannr/stacks/suites/orders.json").requests, requests: requests(root),
    environments: json(root, ".sannr/stacks/orders/stack.json").environments, values: Object.fromEntries(everyFile(root, ".sannr/stacks/orders/local/requests").map((file) => [file, text(root, file)])) });
  // The exported file leaves out the one request the importer cannot convert, and says so.
  const todo = (root) => json(root, ".sannr/stacks/suites/orders.todo.json").filter((entry) => entry.id !== "admin/upload");
  const before = state(origin), beforeTodo = todo(origin);
  assert.equal(Object.keys(before.requests).length, 3);

  assert.equal(cli(fresh, ["import", join(folder, "back.json"), ...flags]).status, 0);
  assert.deepEqual(state(fresh), before, "a fresh project arrives at the same steps, saved requests (reference, id and document), values and environments");
  assert.deepEqual(todo(fresh), beforeTodo, "and the same todo entries");

  const over = cli(origin, ["import", join(folder, "back.json"), ...flags]);
  assert.equal(over.status, 0, over.stderr);
  assert.deepEqual(state(origin), before, "over the original nothing changes");
  assert.deepEqual(todo(origin), beforeTodo);
  for (const reference of ["list-regions", "admin/create-order", "admin/get-order"]) assert.ok(over.stdout.includes(`orders/${reference}: unchanged`));

  // Both projects send the same requests.
  const wire = async (root) => {
    fillCredential(root, "orders", "dev", "ORDERS_TOKEN", "token-for-both");
    const file = join(root, valuesPath("orders", "orders/admin/get-order"));
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), orderId: "o-17" }));
    const start = server.seen.length;
    for (const reference of ["orders/list-regions", "orders/admin/create-order", "orders/admin/get-order"]) assert.equal((await savedRun(root, "orders", reference)).status, 0);
    return server.seen.slice(start).map(({ method, path, query, headers, body }) => ({ method, path, query, trace: headers["x-trace"] ?? null, authorization: headers.authorization, body }));
  };
  const first = await wire(origin), second = await wire(fresh);
  assert.deepEqual(second, first);
  assert.deepEqual(first.map((entry) => [entry.method, entry.path]), [["GET", "/api/v2/regions"], ["POST", "/api/v2/orders"], ["GET", "/api/v2/orders/o-17"]]);
});

test("MIG-4-12: an agent sends an imported request through the api_saved_requests tool with its values file", async (t) => {
  const root = project(t), folder = downloads(t), server = await api(t);
  const source = write(folder, "catalog.postman_collection.json", { info: { name: "Catalog", schema: SCHEMA }, item: [item("List items", "GET", `${server.origin}/v1/items?page=3`)] });
  assert.equal(cli(root, ["import", source, "--environment-name", "dev"]).status, 0);
  const child = spawn(process.execPath, [SERVER], { cwd: root, env: cleanEnv({ API_CONTEXT_DIR: root }), stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill());
  const reply = await new Promise((done, failed) => {
    let buffer = "";
    const timer = setTimeout(() => failed(new Error("the stdio server did not answer")), 25000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk; const lines = buffer.split("\n"); buffer = lines.pop() ?? "";
      for (const line of lines) { let message; try { message = JSON.parse(line); } catch { continue; } if (message.id === 7) { clearTimeout(timer); done(message); } }
    });
    child.stdin.write(`${[{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "api_saved_requests", arguments: { action: "run", ref: "catalog/list-items", inputFile: valuesPath("catalog", "catalog/list-items") } } },
    ].map((message) => JSON.stringify(message)).join("\n")}\n`);
  });
  const result = JSON.parse(reply.result.content[0].text);
  assert.equal((result.result ?? result).status, 200, reply.result.content[0].text.slice(0, 300));
  assert.deepEqual(server.seen.map((entry) => [entry.method, entry.path, entry.query]), [["GET", "/v1/items", { page: "3" }]]);
});
