// `sannr import capture`: one imported request that has no check is sent once
// on the operator's word, a check is proposed from the shape of the response,
// and on accept the request becomes a suite step labelled observed.
//
//   node --test --test-timeout=60000 test/import-capture.test.mjs
//
// Every collection, environment, response and value here is synthetic and
// built in this file. Each test drives the installed command and a server in
// this process, because each claim is about what a person sees, what lands on
// disk and what goes on the wire. Nothing is sent anywhere but loopback.

import './helpers/isolated-home.mjs';
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

const CLI = resolve("bin/cli.mjs");
const SCHEMA = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";
const MARKER = "Observed by Sannr: ";

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "import-capture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}
function downloads(t) {
  const folder = mkdtempSync(join(tmpdir(), "postman-downloads-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
const cleanEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("API_") && !/^(?:ORDERS|OTHER)_/.test(key))),
  NO_COLOR: "1", API_USAGE_LOG: "/dev/null", API_CONTEXT_OFF: "1", ...extra });
// The server is in this process, so no command may block it: every call is asynchronous.
const execFileAsync = promisify(execFile);
async function cli(root, args, extraEnv = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", timeout: 40000, env: cleanEnv(extraEnv) });
    return { status: 0, stdout, stderr };
  } catch (error) { return { status: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }; }
}
const capture = async (root, args, extraEnv) => { const result = await cli(root, ["import", "capture", ...args, "--json"], extraEnv); return { ...result, report: result.stdout.trim().startsWith("{") ? JSON.parse(result.stdout) : null }; };
const errorCode = (result) => JSON.parse(result.stderr).error.code;
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const json = (root, path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const text = (root, path) => readFileSync(join(root, path), "utf8");
const write = (root, name, value) => { const file = join(root, name); writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2)); return file; };
const committable = (root) => git(root, "ls-files", "--cached", "--others", "--exclude-standard").split("\n").filter(Boolean);
const committed = (root) => Object.fromEntries(committable(root).map((file) => [file, text(root, file)]));
const everyFile = (root, folder = "") => readdirSync(join(root, folder), { withFileTypes: true }).filter((entry) => entry.name !== ".git")
  .flatMap((entry) => entry.isDirectory() ? everyFile(root, join(folder, entry.name)) : [join(folder, entry.name)]);
const plain = (word) => `${word}-${randomUUID().slice(0, 13)}`;
const shaped = () => ["sk", "live", randomUUID().replaceAll("-", "")].join("_");

const passes = { listen: "test", script: { type: "text/javascript", exec: ['pm.test("ok", function () { pm.response.to.have.status(200); });'] } };
const item = (name, method, raw, extra = {}) => ({ name, request: { method, url: { raw }, ...extra } });
const rawJson = (value) => ({ mode: "raw", raw: JSON.stringify(value), options: { raw: { language: "json" } } });
const variable = (key, value, type = "default") => ({ key, value, type, enabled: true });
const environment = (name, values) => ({ id: randomUUID(), name, values, _postman_variable_scope: "environment" });

// A loopback API. `answers` maps a path to what it returns: `{ status, body }`.
async function api(t, answers = {}) {
  const seen = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const url = new URL(request.url, "http://loopback.invalid");
      seen.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: request.headers, body });
      const answer = answers[url.pathname] ?? { status: 200, body: { ok: true } };
      response.writeHead(answer.status ?? 200, { "content-type": answer.type ?? "application/json" });
      response.end(answer.text ?? JSON.stringify(answer.body ?? null));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  return { origin: `http://127.0.0.1:${server.address().port}`, seen, answers };
}
const order = () => ({ id: "ord-1", total: 12.5, open: true, note: null, customer: { name: "Ada", address: { city: "Ulm", geo: { lat: 48.4 } } }, items: [{ sku: "a" }] });
const TODO = ".sannr/stacks/suites";

// A collection with no test at all whose requests spell out the loopback host,
// imported under a named environment: the usual start for capture.
async function catalogProject(t, server, items, { name = "Catalog", flags = [] } = {}) {
  const root = project(t), folder = downloads(t);
  const source = write(folder, "catalog.postman_collection.json", { info: { name, schema: SCHEMA }, item: items });
  const imported = await cli(root, ["import", source, "--environment-name", "dev", ...flags]);
  assert.equal(imported.status, 0, imported.stderr + imported.stdout);
  return { root, folder, source, imported, suite: name.toLowerCase() };
}

test("MIG-5-01 and MIG-5-08: the bare command lists what can be captured and what cannot, with reasons, and sends nothing; what cannot be captured is never sent, also when named", async (t) => {
  const root = project(t), folder = downloads(t), server = await api(t);
  const source = write(folder, "orders.postman_collection.json", { info: { name: "Orders", schema: SCHEMA }, item: [
    item("List orders", "GET", "{{baseUrl}}/orders"),
    item("By region", "GET", "{{baseUrl}}/regions/{{region}}/orders"),
    item("Needs id", "GET", "{{baseUrl}}/orders/{{orderId}}"),
    item("Upload", "POST", "{{baseUrl}}/upload", { body: { mode: "formdata", formdata: [] } }),
    item("Edited", "GET", "{{baseUrl}}/edited"),
    item("Create", "POST", "{{baseUrl}}/orders", { body: rawJson({ sku: "a" }) }),
  ] });
  const environmentFile = write(folder, "dev.postman_environment.json", environment("Dev", [variable("baseUrl", server.origin), variable("region", "")]));
  const imported = await cli(root, ["import", source, "--environment-file", environmentFile]);
  assert.equal(imported.status, 0, imported.stderr);
  assert.match(imported.stdout, /4 of the saved request\(s\) can be captured \(3 read\(s\), 1 write\(s\)\)/);
  assert.ok(imported.stdout.includes("import capture --suite orders"));
  // A person changes one todo entry by hand: it is no longer what the import vouched for.
  const todo = json(root, `${TODO}/orders.todo.json`);
  todo.find((entry) => entry.id === "edited").path = "/elsewhere";
  write(root, `${TODO}/orders.todo.json`, `${JSON.stringify(todo, null, 2)}\n`);

  const listed = await capture(root, []);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.report.listing.candidates.map((row) => [row.id, row.method, row.kind]), [["list-orders", "GET", "read"], ["by-region", "GET", "read"], ["create", "POST", "write"]]);
  const cannot = Object.fromEntries(listed.report.listing.not_capturable.map((row) => [row.id, row]));
  assert.equal(cannot["needs-id"].code, "IMPORT_CAPTURE_VARIABLE_UNDEFINED");
  assert.deepEqual(cannot["needs-id"].needs, ["orderId"]);
  assert.equal(cannot.upload.code, "IMPORT_REQUEST_BODY_UNSUPPORTED", "the reason is the import's own code");
  assert.equal(cannot.edited.code, "IMPORT_CAPTURE_ENTRY_CHANGED");
  const printed = await cli(root, ["import", "capture", "--suite", "orders"]);
  assert.match(printed.stdout, /Nothing was sent/);
  assert.match(printed.stdout, /needs-id: it needs a value for orderId/);

  // Naming one of them sends nothing, and neither does anything named beside it.
  for (const id of ["needs-id", "upload", "edited", "no-such-request"]) {
    const refused = await capture(root, [id, "list-orders"]);
    assert.equal(refused.status, 1);
    assert.ok(refused.report.sent.every((row) => row.outcome === "refused"), id);
  }
  // A candidate whose placeholder has no value yet is refused by the runner, by its code, before anything is sent.
  const waiting = await capture(root, ["by-region"]);
  assert.deepEqual([waiting.report.sent[0].outcome, waiting.report.sent[0].code], ["refused", "UNRESOLVED_PLACEHOLDER"]);
  assert.equal(server.seen.length, 0, "the server saw no request in any of this");
  assert.deepEqual(readdirSync(join(root, ".sannr/stacks/orders/local")).filter((name) => name === "captures"), [], "and nothing is pending");
});

test("MIG-5-02, MIG-5-03, MIG-5-09 and MIG-5-13: a named read is sent once and only proposes; accept writes the observed step without sending; a stale or repeated accept is refused; discard removes the pending record only", async (t) => {
  const server = await api(t, { "/v1/orders/7": { body: order() } });
  const { root, source } = await catalogProject(t, server, [
    item("Get order", "GET", `${server.origin}/v1/orders/7?expand=items`, { header: [{ key: "X-Trace", value: "t-1" }] }),
    item("Health", "GET", `${server.origin}/v1/health`),
  ]);
  assert.ok(!existsSync(join(root, `${TODO}/catalog.json`)), "a collection with no check has no suite file yet");
  const before = committed(root);

  // Observe: exactly one request, as the collection wrote it.
  const observed = await capture(root, ["get-order"]);
  assert.equal(observed.status, 0, observed.stderr + observed.stdout);
  assert.deepEqual(server.seen.map((entry) => [entry.method, entry.path, entry.query, entry.headers["x-trace"]]), [["GET", "/v1/orders/7", { expand: "items" }, "t-1"]]);
  const [sent] = observed.report.sent;
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.expect, [{ status: 200 }, { json: "customer", type: "object" }, { json: "id", type: "string" }, { json: "items", type: "array" }, { json: "note", exists: true },
    { json: "open", type: "boolean" }, { json: "total", type: "number" }, { json: "customer.address", type: "object" }, { json: "customer.name", type: "string" },
    { json: "customer.address.city", type: "string" }, { json: "customer.address.geo", type: "object" }], "the status, then presence and type, top level first, three levels deep, arrays not entered");
  assert.deepEqual(sent.left_out.map((entry) => entry.count), [1], "the field below the third level is counted");
  // Nothing committed changed; the pending record and the run file are private.
  assert.deepEqual(committed(root), before);
  const pending = `.sannr/stacks/catalog/local/captures/${sent.observation}.json`, run = `.sannr/evidence/catalog/${sent.run}.json`;
  for (const file of [pending, run]) {
    assert.ok(existsSync(join(root, file)), file);
    assert.equal(spawnSync("git", ["check-ignore", "--quiet", "--", file], { cwd: root }).status, 0, `${file} is ignored by Git`);
    if (process.platform !== "win32") assert.equal(statSync(join(root, file)).mode & 0o777, 0o600);
  }
  assert.ok(sent.accept.endsWith(`import capture --suite catalog --accept ${sent.observation}`));

  // A second observation of another request, to discard and to go stale later.
  const health = (await capture(root, ["health"])).report.sent[0];
  const second = (await capture(root, ["get-order"])).report.sent[0];
  const third = (await capture(root, ["health"])).report.sent[0];
  assert.equal(server.seen.length, 4);

  // Accept: nothing is sent; the suite file is created with the step and its label.
  const accepted = await capture(root, ["--accept", sent.observation]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(server.seen.length, 4, "accept sends nothing");
  const suite = json(root, `${TODO}/catalog.json`);
  assert.deepEqual(suite.requests.map((step) => step.id), ["get-order"]);
  assert.deepEqual(suite.requests[0].expect, sent.expect);
  assert.deepEqual(suite.requests[0].assertion_provenance, sent.expect.map(() => "observed"));
  assert.ok((await cli(root, ["suite", "list"])).stdout.includes("catalog"), "suite list now lists it");
  assert.deepEqual(json(root, `${TODO}/catalog.todo.json`).map((entry) => entry.id), ["health"], "the todo file lost the entry");
  const record = json(root, `${TODO}/catalog.provenance.json`).observed["get-order"];
  assert.deepEqual([record.environment, record.run, record.status, /^\d{4}-\d{2}-\d{2}$/.test(record.date)], ["dev", sent.run, 200, true]);
  assert.ok(!existsSync(join(root, pending)), "the pending record is gone");

  // The step passes against the same server, and fails naming the field when the response changes.
  assert.equal((await cli(root, ["suite", "run", "catalog", "--env", "dev"])).status, 0);
  const changed = order(); delete changed.total; changed.open = "yes";
  server.answers["/v1/orders/7"] = { body: changed };
  const failing = await cli(root, ["suite", "run", "catalog", "--env", "dev"]);
  assert.equal(failing.status, 1);
  assert.match(failing.stdout, /json total type/);
  assert.match(failing.stdout, /json open type/);

  // The second time, and after the request became a step, accept refuses and changes nothing.
  const state = committed(root);
  assert.equal(errorCode(await cli(root, ["import", "capture", "--accept", sent.observation])), "IMPORT_CAPTURE_NOT_FOUND");
  assert.equal(errorCode(await cli(root, ["import", "capture", "--accept", second.observation])), "IMPORT_CAPTURE_ALREADY_STEP");
  // A pending record can only hold what a proposal writes. One that was given a clause with a value is not accepted.
  const tampered = `.sannr/stacks/catalog/local/captures/${third.observation}.json`, altered = json(root, tampered);
  altered.expect.push({ json: "ok", equals: "a value somebody typed in" });
  write(root, tampered, JSON.stringify(altered));
  assert.equal(errorCode(await cli(root, ["import", "capture", "--accept", third.observation])), "IMPORT_CAPTURE_UNREADABLE");
  assert.deepEqual(committed(root), state);
  // A todo entry changed after it was observed is no longer the request that was sent.
  const todo = json(root, `${TODO}/catalog.todo.json`);
  todo[0].params = { verbose: "1" };
  write(root, `${TODO}/catalog.todo.json`, `${JSON.stringify(todo, null, 2)}\n`);
  const edited = committed(root);
  assert.equal(errorCode(await cli(root, ["import", "capture", "--accept", health.observation])), "IMPORT_CAPTURE_ENTRY_CHANGED");
  assert.deepEqual(committed(root), edited);
  assert.notDeepEqual(edited, state);
  // Discard removes the pending record and nothing else.
  const discarded = await capture(root, ["--discard", health.observation]);
  assert.equal(discarded.status, 0, discarded.stderr);
  assert.ok(!existsSync(join(root, `.sannr/stacks/catalog/local/captures/${health.observation}.json`)));
  assert.deepEqual(committed(root), edited);
  assert.equal(server.seen.length, 6, "only the two suite runs were sent since");
  assert.ok(source);
});

test("MIG-5-04: no value of a response reaches a committed file, the pending record or any output, and a secret-looking key is in no clause", async (t) => {
  const value = { name: plain("name"), city: plain("city"), token: shaped(), note: plain("note") }, secretKey = shaped();
  const body = { customer: { name: value.name, city: value.city }, session: value.token, note: value.note, count: 48291337, [secretKey]: "x", "dotted.key": 1 };
  const wide = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`field_${String(index).padStart(2, "0")}`, true]));
  const server = await api(t, { "/v1/profile": { body }, "/v1/wide": { body: wide } });
  const { root, source } = await catalogProject(t, server, [item("Profile", "GET", `${server.origin}/v1/profile`), item("Wide", "GET", `${server.origin}/v1/wide`)]);
  // Somebody removed the rule that keeps the private folder out of Git. Capture puts it back before it writes there.
  const ignore = join(root, ".sannr/.gitignore");
  writeFileSync(ignore, readFileSync(ignore, "utf8").split("\n").filter((line) => line !== "/stacks/*/local/").join("\n"));
  const outputs = [await cli(root, ["import", "capture", "profile"]), await cli(root, ["import", "capture", "profile", "--json"])];
  const observation = JSON.parse(outputs[1].stdout).sent[0];
  const pending = text(root, `.sannr/stacks/catalog/local/captures/${observation.observation}.json`);
  assert.equal(spawnSync("git", ["check-ignore", "--quiet", "--", `.sannr/stacks/catalog/local/captures/${observation.observation}.json`], { cwd: root }).status, 0, "the pending record is ignored by Git");
  // A proposal holds at most 25 clauses, the status included; the rest are counted.
  const bounded = JSON.parse((await cli(root, ["import", "capture", "wide", "--json"])).stdout).sent[0];
  assert.equal(bounded.expect.length, 25);
  assert.deepEqual(bounded.left_out.map((entry) => entry.count), [6]);
  outputs.push(await cli(root, ["import", "capture"]), await cli(root, ["import", "capture", "--accept", observation.observation]), await cli(root, ["import", "readiness", "--suite", "catalog"]),
    await cli(root, ["import", source, "--environment-name", "dev"]), await cli(root, ["export", "postman", "--suite", "catalog", "--out", "back.json"]));
  for (const result of outputs) assert.equal(result.status, 0, result.stderr + result.stdout);
  const printed = outputs.map((result) => result.stdout + result.stderr).join("\n");
  const files = committed(root);
  assert.ok(Object.keys(files).includes(`${TODO}/catalog.json`) && Object.keys(files).includes("back.json"));
  for (const secret of [...Object.values(value), "48291337", secretKey]) {
    assert.ok(!printed.includes(secret), "no output holds a value of the response");
    assert.ok(!pending.includes(secret), "the pending record holds none");
    for (const [file, content] of Object.entries(files)) assert.ok(!content.includes(secret), `${file} holds none`);
  }
  // The secret-shaped value is in no file at all: the engine replaces it before its own run file is written.
  for (const file of everyFile(root)) assert.ok(!text(root, file).includes(value.token), file);
  // What the check says is names and types. The secret-looking key and the dotted key are counted, not named.
  assert.deepEqual(observation.expect, [{ status: 200 }, { json: "count", type: "number" }, { json: "customer", type: "object" }, { json: "note", type: "string" }, { json: "session", type: "string" },
    { json: "customer.city", type: "string" }, { json: "customer.name", type: "string" }]);
  assert.equal(observation.left_out.reduce((sum, entry) => sum + entry.count, 0), 2);
});

test("MIG-5-05, MIG-5-06 and MIG-5-07: reads may go together and a write only alone; a production default sends nothing unless named and never a write; a response that is not 2xx proposes nothing", async (t) => {
  const server = await api(t, { "/v1/missing": { status: 404, body: { error: "none" } }, "/v1/broken": { status: 500, body: { error: "boom" } }, "/v1/text": { type: "text/plain", text: "pong" } });
  const items = [item("List", "GET", `${server.origin}/v1/items`), item("Create", "POST", `${server.origin}/v1/items`, { body: rawJson({ sku: "a" }) }),
    item("Remove", "DELETE", `${server.origin}/v1/items/9`), item("Missing", "GET", `${server.origin}/v1/missing`), item("Broken", "GET", `${server.origin}/v1/broken`), item("Ping", "GET", `${server.origin}/v1/text`)];
  const { root } = await catalogProject(t, server, items);
  const before = committed(root);

  // --reads: every read, in the collection's order, and no write.
  const reads = await capture(root, ["--reads"]);
  assert.deepEqual(server.seen.map((entry) => `${entry.method} ${entry.path}`), ["GET /v1/items", "GET /v1/missing", "GET /v1/broken", "GET /v1/text"]);
  const outcome = Object.fromEntries(reads.report.sent.map((row) => [row.item, row]));
  // A 404 and a 500 are reported and propose nothing; a body that is not JSON proposes the status alone.
  assert.deepEqual([outcome.missing.outcome, outcome.missing.status, outcome.missing.expect], ["nothing-proposed", 404, undefined]);
  assert.deepEqual([outcome.broken.outcome, outcome.broken.status, outcome.broken.observation], ["nothing-proposed", 500, undefined]);
  assert.deepEqual(outcome.ping.expect, [{ status: 200 }]);
  assert.equal(reads.status, 1, "a response that proposes nothing is not a success");
  assert.equal(readdirSync(join(root, ".sannr/stacks/catalog/local/captures")).length, 2, "only the two 2xx responses left something to accept");
  assert.deepEqual(committed(root), before, "and nothing is committed");

  // A write named with anything else sends nothing; named alone it is sent once.
  const together = await capture(root, ["create", "list"]);
  assert.ok(together.report.sent.every((row) => row.code === "IMPORT_CAPTURE_WRITE_ALONE"));
  assert.equal((await capture(root, ["create", "remove"])).report.sent[0].code, "IMPORT_CAPTURE_WRITE_ALONE");
  assert.equal(server.seen.length, 4);
  const alone = await capture(root, ["create"]);
  assert.equal(alone.status, 0, alone.stdout);
  assert.deepEqual(server.seen.slice(4).map((entry) => [entry.method, entry.path, entry.body]), [["POST", "/v1/items", '{"sku":"a"}']]);

  // Production. The default environment is marked production: nothing goes out unless --env names it,
  // and a write there stays the engine's refusal.
  const live = await catalogProject(t, server, items, { flags: ["--production", "dev"] });
  assert.equal(json(live.root, ".sannr/stacks/catalog/stack.json").environments.dev.production, true);
  const unnamed = await capture(live.root, ["list"]);
  assert.deepEqual([unnamed.status, unnamed.report.sent[0].code], [1, "IMPORT_CAPTURE_PRODUCTION_NOT_NAMED"]);
  assert.equal(server.seen.length, 5);
  const named = await capture(live.root, ["list", "--env", "dev"]);
  assert.equal(named.report.sent[0].outcome, "proposed");
  assert.equal(server.seen.length, 6, "a read goes out once the environment is named");
  const write_ = await capture(live.root, ["create", "--env", "dev"]);
  assert.deepEqual([write_.report.sent[0].outcome, write_.report.sent[0].code], ["refused", "PRODUCTION_WRITE_REFUSED"]);
  assert.equal(server.seen.length, 6, "a write to production is never sent");
});

test("MIG-5-10: an accepted step survives an import of the unchanged collection; a changed request goes back to the todo file by name; a test in the collection replaces the observed check; the saved request stays", async (t) => {
  const server = await api(t, { "/v1/orders/7": { body: order() } });
  const collection = [item("Get order", "GET", `${server.origin}/v1/orders/7`), item("Health", "GET", `${server.origin}/v1/health`)];
  const { root, folder, source } = await catalogProject(t, server, collection);
  const sent = (await capture(root, ["get-order"])).report.sent[0];
  assert.equal((await cli(root, ["import", "capture", "--accept", sent.observation])).status, 0);
  const step = json(root, `${TODO}/catalog.json`).requests[0];
  const importAgain = async () => { const result = await cli(root, ["import", source, "--environment-name", "dev"]); assert.equal(result.status, 0, result.stderr + result.stdout); return result; };
  const reportOf = async () => JSON.parse((await cli(root, ["import", source, "--environment-name", "dev", "--json"])).stdout).report;

  // Unchanged: the step is kept, with its label; its saved request stays planned and is not named as dropped.
  const same = await importAgain();
  assert.deepEqual(json(root, `${TODO}/catalog.json`).requests, [step]);
  assert.deepEqual((await reportOf()).observed, { kept: ["get-order"], stale: [], replaced: [], gone: [] });
  assert.match(same.stdout, /1 request\(s\) keep the check capture observed/);
  assert.ok(!same.stdout.includes("was written by an earlier import and is kept"), "the saved request is not reported as dropped");
  const manifest = json(root, `${TODO}/catalog.provenance.json`);
  assert.equal(manifest.saved_requests["get-order"].planned, undefined);
  assert.ok(manifest.observed["get-order"] && existsSync(join(root, ".sannr/requests/catalog/get-order.json")));
  const counted = JSON.parse((await cli(root, ["import", "readiness", "--suite", "catalog", "--json"])).stdout);
  assert.deepEqual(counted.observed, { requests: 1, checks: step.expect.length }, "readiness counts observed checks apart");
  assert.equal((await reportOf()).counts.assertions_observed, step.expect.length);
  assert.equal((await reportOf()).counts.assertions_translated, 0);

  // The source request changes: the check was observed for an earlier form, so it is back in the todo file.
  collection[0].request.url.raw = `${server.origin}/v1/orders/7?expand=items`;
  write(folder, "catalog.postman_collection.json", { info: { name: "Catalog", schema: SCHEMA }, item: collection });
  assert.deepEqual((await reportOf()).observed, { kept: [], stale: ["get-order"], replaced: [], gone: [] });
  const stale = await importAgain();
  assert.match(stale.stdout, /get-order: its check was observed for an earlier form of the request/);
  assert.ok(json(root, `${TODO}/catalog.todo.json`).some((entry) => entry.id === "get-order"));
  assert.equal(json(root, `${TODO}/catalog.provenance.json`).observed, undefined);
  // It was the suite's only step, so the suite file goes with it: a suite that still ran the old check would contradict the report.
  assert.ok(!existsSync(join(root, `${TODO}/catalog.json`)));
  assert.match(stale.stdout, /The suite file the last import or an accepted capture wrote is removed/);

  // Observed and accepted again; then the collection gains a test of its own for it.
  const again = (await capture(root, ["get-order"])).report.sent[0];
  assert.equal((await cli(root, ["import", "capture", "--accept", again.observation])).status, 0);
  collection[0].event = [passes];
  write(folder, "catalog.postman_collection.json", { info: { name: "Catalog", schema: SCHEMA }, item: collection });
  const replaced = await importAgain();
  assert.match(replaced.stdout, /get-order: the collection now has a test for it; that test is its check, and the observed one was replaced/);
  const now = json(root, `${TODO}/catalog.json`).requests.find((entry) => entry.id === "get-order");
  assert.deepEqual([now.expect, now.assertion_provenance], [[{ status: 200 }], ["translated"]]);
});

test("MIG-Q45: an import removes a suite file only when an import or an accepted capture wrote exactly that file; a file a person wrote or changed is left byte for byte, and the report says so", async (t) => {
  const server = await api(t, { "/v1/orders/7": { body: order() } });
  const folder = downloads(t);
  const untested = (name) => write(folder, `${name}.postman_collection.json`, { info: { name, schema: SCHEMA }, item: [item("Get order", "GET", `${server.origin}/v1/orders/7`)] });
  const mine = write(folder, "mine.json", { v: 2, requests: [{ id: "mine", method: "GET", path: "/health", expect: [{ status: 200 }] }] });
  const flags = (source, name) => ["import", source, "--suite", name, "--environment-name", "dev"];
  const kept = (result) => {
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.ok(!/The suite file (?:an earlier import or capture left|the last import or an accepted capture wrote)/.test(result.stdout), "it does not say an import or a capture left the file");
    assert.ok(!result.stdout.includes("removed"), "nothing is said to be removed");
  };

  // A person saved a suite called shop. No import has run here. An import of that name with no check must not touch it.
  const hand = project(t), shop = `${TODO}/shop.json`;
  assert.equal((await cli(hand, ["suite", "save", "shop", mine])).status, 0);
  const written = text(hand, shop);
  for (const extra of [["--dry-run"], []]) {
    const result = await cli(hand, [...flags(untested("Shop"), "shop"), ...extra]);
    kept(result);
    assert.match(result.stdout, /A suite file named shop\.json is there\. No import or accepted capture is on record as having written it, so it is left as it is\./);
    assert.equal(text(hand, shop), written, "the file is byte for byte what the person saved");
  }
  assert.deepEqual(JSON.parse((await cli(hand, [...flags(untested("Shop"), "shop"), "--json"])).stdout).report.suite_file, { action: "keep", reason: "not-written-by-an-import" });

  // An import with no check ran first; then a person saves a suite under that name; the next import leaves it.
  const later = project(t);
  assert.equal((await cli(later, flags(untested("Shop"), "shop"))).status, 0);
  assert.equal((await cli(later, ["suite", "save", "shop", mine])).status, 0);
  const saved = text(later, shop);
  kept(await cli(later, flags(untested("Shop"), "shop")));
  assert.equal(text(later, shop), saved);

  // An accepted capture wrote the suite file, and a person then changed it. When the request's
  // check goes stale the file stays, and the report says the request is still a step in it.
  const edited = project(t), source = untested("Catalog"), catalog = `${TODO}/catalog.json`;
  assert.equal((await cli(edited, flags(source, "catalog"))).status, 0);
  const sent = (await capture(edited, ["--suite", "catalog", "get-order"])).report.sent[0];
  assert.equal((await cli(edited, ["import", "capture", "--suite", "catalog", "--accept", sent.observation])).status, 0);
  const changed = json(edited, catalog);
  changed.requests[0].expect.push({ json: "id", equals: "ord-1" });
  changed.requests[0].assertion_provenance.push("translated");
  write(edited, catalog, `${JSON.stringify(changed, null, 2)}\n`);
  const byHand = text(edited, catalog);
  write(folder, "Catalog.postman_collection.json", { info: { name: "Catalog", schema: SCHEMA }, item: [item("Get order", "GET", `${server.origin}/v1/orders/7?expand=items`)] });
  const stale = await cli(edited, flags(source, "catalog"));
  kept(stale);
  assert.match(stale.stdout, /It was changed since an import or an accepted capture wrote it, so it is left as it is\. 1 request\(s\) now in the todo file is still a step in that file: get-order\./);
  assert.equal(text(edited, catalog), byHand);
  // The same request, with the file as the accept wrote it, is the case the import does remove (MIG-5-10).
});

test("MIG-5-11: export writes an observed check as a marked test, and an import of that file into a fresh project reads it back as observed and makes no test claim of it", async (t) => {
  const server = await api(t, { "/v1/orders/7": { body: order() } });
  const { root, folder } = await catalogProject(t, server, [item("Get order", "GET", `${server.origin}/v1/orders/7`), checked(item("Health", "GET", `${server.origin}/v1/health`))]);
  const sent = (await capture(root, ["get-order"])).report.sent[0];
  assert.equal((await cli(root, ["import", "capture", "--accept", sent.observation])).status, 0);
  const exported = await cli(root, ["export", "postman", "--suite", "catalog", "--out", join(folder, "back.json"), "--allow-outside-project", "--json"]);
  assert.equal(exported.status, 0, exported.stderr);
  const { report } = JSON.parse(exported.stdout), back = JSON.parse(readFileSync(join(folder, "back.json"), "utf8"));
  assert.equal(report.observed_checks.written, sent.expect.length);
  assert.ok(!report.collection_losses.some((loss) => /provenance/.test(loss.what)), "an observed check is no loss of provenance");
  const names = (entry) => entry.event[0].script.exec.filter((line) => line.startsWith("pm.test(")).map((line) => JSON.parse(line.slice("pm.test(".length, line.indexOf(", function"))));
  const order_ = back.item.find((entry) => entry.name === "get-order"), health = back.item.find((entry) => entry.name === "health");
  assert.ok(names(order_).length > 0 && names(order_).every((name) => name.startsWith(MARKER)), "every observed check is a test whose name begins with the marker");
  assert.ok(names(health).every((name) => !name.startsWith(MARKER)), "the collection's own test is not marked");

  // In Postman a person gives the exported base URL variable its value. With a
  // host to bind to, a test the collection's authors wrote becomes an
  // imported test claim in a fresh project; an observed check must not.
  back.variable.find((entry) => entry.key === "baseUrl").value = "https://fixture.invalid";
  write(folder, "back.json", back);
  const fresh = project(t);
  const imported = await cli(fresh, ["import", join(folder, "back.json"), "--suite", "catalog"]);
  assert.equal(imported.status, 0, imported.stderr + imported.stdout);
  const steps = Object.fromEntries(json(fresh, `${TODO}/catalog.json`).requests.map((step) => [step.id, step]));
  assert.deepEqual(steps["get-order"].expect, sent.expect);
  assert.deepEqual(steps["get-order"].assertion_provenance, sent.expect.map(() => "observed"));
  assert.deepEqual(steps.health.assertion_provenance, ["translated"]);
  // One source claim, for the one test the collection's authors wrote. None for the observed check.
  assert.match(imported.stdout, /imported test knowledge: recorded; 1 source claims/);
  const again = JSON.parse((await cli(fresh, ["import", join(folder, "back.json"), "--suite", "catalog", "--json"])).stdout).report;
  assert.deepEqual([again.counts.assertions_observed, again.counts.assertions_translated], [sent.expect.length, 1]);
});

test("MIG-5-12: with a contract bound the engine's record of the observation is the only one; with none bound nothing is written to the shared file, and capture says so", async (t) => {
  const server = await api(t, { "/items/77": { body: { id: "77", name: "Lamp" } } });
  const context = { API_CONTEXT_OFF: "0" };
  // A stack with a contract that declares the operation.
  const bound = project(t), folder = downloads(t);
  write(bound, "catalog.openapi.json", { openapi: "3.0.3", info: { title: "Catalog", version: "1" }, paths: {
    "/items/{itemId}": { get: { parameters: [{ name: "itemId", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" } } } } } });
  assert.equal((await cli(bound, ["stack", "add", "catalog", "--base-url", server.origin, "--contract", "catalog.openapi.json", "--env", "dev"], context)).status, 0);
  const source = write(folder, "catalog.postman_collection.json", { info: { name: "Catalog", schema: SCHEMA }, item: [item("Get item", "GET", `${server.origin}/items/77`)] });
  assert.equal((await cli(bound, ["import", source, "--stack", "catalog", "--environment-name", "dev"], context)).status, 0);
  const observations = (root) => Object.values(json(root, ".sannr/stacks/catalog/sannr.json").api_context?.operations ?? {}).flatMap((entry) => entry.observations ?? []);
  const sent = (await capture(bound, ["get-item"], context)).report.sent[0];
  assert.deepEqual(sent.context, { state: "recorded", code: null });
  assert.equal(observations(bound).length, 1, "the engine recorded the observation when the request was sent");
  const accepted = await cli(bound, ["import", "capture", "--accept", sent.observation], context);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /recorded by the engine when the request was sent; nothing was recorded twice/);
  assert.equal(observations(bound).length, 1, "accept records nothing twice");

  // No contract: the shared file gets no observation, by the engine's own rule.
  const loose = await catalogProject(t, server, [item("Get item", "GET", `${server.origin}/items/77`)]);
  const unbound = (await capture(loose.root, ["get-item"], context)).report.sent[0];
  assert.deepEqual(unbound.context, { state: "not-recorded", code: "CONTRACT_NOT_BOUND" });
  assert.equal((await cli(loose.root, ["import", "capture", "--accept", unbound.observation], context)).status, 0);
  assert.ok(!existsSync(join(loose.root, ".sannr/stacks/catalog/sannr.json")) || observations(loose.root).length === 0);
});

function checked(entry) { return { ...entry, event: [passes] }; }
