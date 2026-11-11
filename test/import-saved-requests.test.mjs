// Postman requests with no test, through `sannr import` and back out through
// `sannr export postman`: every complete request is accounted for.
//
//   node --test --test-timeout=60000 test/import-saved-requests.test.mjs
//
// Every collection, environment and value here is synthetic and built in this
// file. Each test drives the installed command and, where a request is sent,
// a server in this process, because each claim is about what a person sees,
// what lands on disk and what goes on the wire.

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
