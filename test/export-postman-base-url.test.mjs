// The host a collection spelled out, on the way in and on the way back:
// `sannr import` records where each environment's base URL came from, and
// `sannr export postman --suite` gives a host back only when the collection
// itself held it and the stack environment still points there.
//
//   node --test --test-timeout=60000 test/export-postman-base-url.test.mjs
//
// Every collection, environment and host here is synthetic and built in this
// file. The hosts are loopback addresses: import and export send nothing, and
// where a test asks what a run sends, the host is a server in this process
// that counts what arrives. Each test drives the installed command because
// each claim is about what lands on disk, what the exported file holds, what
// goes on the wire and what a person is told.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";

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

test("MIG-6 record: an import records, for each environment, whether its base URL came from the collection, an environment file or a globals file, with a digest of it and never the URL, and which requests have no host from it", (t) => {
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

  // The record names where a URL came from. It holds no URL. Every request of
  // these collections has its host from the base URL, so none is listed as
  // having no host.
  for (const root of [spelled, mixed, shared]) {
    const record = text(root, RECORD);
    for (const host of ["127.0.0.1", "4010", "4011"]) assert.ok(!record.includes(host), "no host in the record");
    assert.equal(json(root, RECORD).v, 1);
    assert.deepEqual(json(root, RECORD).host_unknown, []);
  }
});

// --- export ------------------------------------------------------------------

const requestsIn = (items) => items.flatMap((entry) => Array.isArray(entry.item) ? requestsIn(entry.item) : [entry]);
const occurrences = (haystack, needle) => haystack.split(needle).length - 1;
/** One export of the suite `orders`: the file's text, the collection and the report. */
function exported(root, out = "orders.exported.json") {
  const result = cli(root, ["export", "postman", "--suite", "orders", "--out", out, "--overwrite", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const file = text(root, out);
  return { file, collection: JSON.parse(file), report: JSON.parse(result.stdout).report, stderr: result.stderr };
}
const baseVariable = (made) => (made.collection.variable ?? []).find((entry) => entry.key === made.report.base_url_variable.name) ?? null;
/** What an import leaves that the way back must reproduce. */
const state = (root) => ({
  environments: json(root, STACK).environments,
  steps: existsSync(join(root, SUITES, "orders.json")) ? json(root, `${SUITES}/orders.json`).requests : null,
  todo: existsSync(join(root, SUITES, "orders.todo.json")) ? json(root, `${SUITES}/orders.todo.json`) : null,
  saved: Object.fromEntries(everyFile(root, ".sannr/requests").map((file) => [file, text(root, file)])),
});
/** The same, as bytes: every committed file an import manages, but the manifest. */
const managedBytes = (root) => Object.fromEntries([STACK, RECORD, ...everyFile(root, SUITES).filter((file) => !file.endsWith(".provenance.json")), ...everyFile(root, ".sannr/requests")]
  .map((file) => [file, text(root, file)]));

// A chained pair, so the file also has a variable with no value; one request
// with no test, which an import keeps as a saved request; one in a folder.
const ordersItems = (head) => [
  item("Ping", "GET", `${head}/ping`, passes),
  item("Create order", "POST", `${head}/orders`, tests('pm.test("created", function () { pm.response.to.have.status(201); });', 'pm.collectionVariables.set("orderId", pm.response.json().id);')),
  item("Get order", "GET", `${head}/orders/{{orderId}}`, passes),
  item("List regions", "GET", `${head}/regions?page=2`),
  { name: "Admin", item: [item("List keys", "GET", `${head}/admin/keys`, passes)] },
];
const SHAPES = {
  "a host in every URL": () => collection(ordersItems(ORIGIN)),
  "a host in every URL and no test": () => collection([item("Ping", "GET", `${ORIGIN}/ping`), item("List regions", "GET", `${ORIGIN}/regions?page=2`)]),
  "a collection variable named baseUrl": () => collection(ordersItems("{{baseUrl}}"), { variable: [{ key: "baseUrl", value: ORIGIN }] }),
  "a collection variable of another name": () => collection(ordersItems("{{apiRoot}}"), { variable: [{ key: "apiRoot", value: `${ORIGIN}/` }] }),
};

for (const [shape, build] of Object.entries(SHAPES)) {
  test(`MIG-6-01, MIG-6-02 and MIG-6-03: ${shape}, imported under a named environment, comes back as the value of the base URL variable, and the exported file imports to the same project`, (t) => {
    const folder = downloads(t), one = project(t), two = project(t);
    const source = write(folder, "orders.postman_collection.json", build());
    ok(cli(one, ["import", source, "--environment-name", "dev"]));
    const first = state(one);
    assert.deepEqual(baseUrls(one), { dev: ORIGIN });

    // The host is the variable's value, once, and no request URL holds it.
    const made = exported(one);
    assert.deepEqual(baseVariable(made), { key: "baseUrl", value: ORIGIN });
    assert.equal(occurrences(made.file, "127.0.0.1"), 1, "the host is in the file once, as that value");
    const urls = requestsIn(made.collection.item).map((entry) => entry.request.url);
    assert.equal(urls.length, first.steps === null ? 2 : 5);
    for (const url of urls) { assert.deepEqual(url.host, ["{{baseUrl}}"]); assert.ok(url.raw.startsWith("{{baseUrl}}/")); }
    assert.deepEqual(made.report.base_url_variable.value, { written: true, stack: "orders", environment: "dev" });
    assert.equal(made.report.base_url_variable.name, "baseUrl");

    // The printed report: the line that lists a variable with no value does
    // not list the one that has a value, and a line says where the value is from.
    const printed = ok(cli(one, ["export", "postman", "--suite", "orders", "--dry-run"])).stdout.split("\n");
    if (first.steps) assert.ok(printed.some((line) => line.includes("orderId")) && printed.filter((line) => line.includes("orderId")).every((line) => !line.includes("baseUrl")));
    assert.ok(printed.some((line) => line.includes("'dev'") && line.includes("'orders'")), "the report names the stack environment the value is from");
    assert.ok(!printed.join("\n").includes("127.0.0.1"), "the report repeats no URL");

    // An export of the stack's saved requests is not part of this: its
    // variable has no value, and its report still says no base URL is written.
    const saved = ok(cli(one, ["export", "postman", "--saved", "orders", "--out", "saved.json", "--json"]));
    assert.deepEqual(json(one, "saved.json").variable.find((entry) => entry.key === "baseUrl"), { key: "baseUrl", value: "" });
    assert.ok(!text(one, "saved.json").includes("127.0.0.1"));
    assert.equal(JSON.parse(saved.stdout).report.base_url_variable.value, undefined);
    assert.notDeepEqual(JSON.parse(saved.stdout).report.withheld_by_design, made.report.withheld_by_design, "the suite's report does not say a base URL is never written");

    // Into a fresh project: the same environment, steps, saved requests and
    // todo entries, and from there the same bytes again.
    const back = join(one, "orders.exported.json");
    ok(cli(two, ["import", back, "--environment-name", "dev"]));
    assert.deepEqual(state(two), first);
    assert.equal(exported(two).file, made.file, "exported again from the fresh project, the file is byte for byte the first export");

    // Over the original: nothing an import manages changes but the manifest,
    // whose source digest is that of another file.
    const before = managedBytes(one);
    ok(cli(one, ["import", back, "--environment-name", "dev"]));
    assert.deepEqual(managedBytes(one), before);
    assert.equal(exported(one).file, made.file);

    // With no environment flag the exported file reads as the first collection
    // does: the same host, steps and todo entries, and the same exit (an
    // import with no environment and no test saves nothing, either way).
    const plain = (file) => { const result = cli(project(t), ["import", file, "--suite", "orders", "--json"]), { report, suite, todo } = JSON.parse(result.stdout);
      const shown = ({ id, method, path, params }) => ({ id, method, path, params });
      return { status: result.status, base_url: report.environment.baseUrl, origins: report.required_origins, steps: suite.requests.map(shown), todo: todo.map(shown) }; };
    assert.deepEqual(plain(back), plain(source));
    assert.equal(plain(back).base_url, ORIGIN);
  });
}

// The cases below each end with no value. `withheld` checks what they share:
// the export still succeeds, the variable is written empty, no loopback host
// is anywhere in the file, and the report gives the reason with its code.
function withheld(made, code, name = "baseUrl") {
  const { value } = made.report.base_url_variable;
  assert.equal(value.written, false);
  assert.equal(value.code, code);
  assert.ok(typeof value.reason === "string" && value.reason.length > 0 && !value.reason.includes("127.0.0.1"));
  assert.deepEqual(baseVariable(made), { key: name, value: "" });
  assert.ok(!made.file.includes("127.0.0.1"), "no host is in the exported file");
}

test("MIG-6-04, MIG-6-05 and MIG-6-06: a host from an environment file or a globals file, a stack pointed elsewhere since the import, a suite with no stack or an unknown environment, a plain import, and a record that is missing, older, unreadable or about something else each export with no value and say why", (t) => {
  const folder = downloads(t);
  const viaVariable = write(folder, "variable.json", collection([item("Ping", "GET", "{{host}}/ping", passes)]));
  const spelled = write(folder, "spelled.json", collection([item("Ping", "GET", `${ORIGIN}/ping`, passes)]));

  // MIG-6-04: the environment file held the host.
  const fromFile = project(t);
  ok(cli(fromFile, ["import", viaVariable, ...environmentFlags(folder, { "dev.json": environment("Dev", [variable("host", ORIGIN)]) })]));
  assert.deepEqual(baseUrls(fromFile), { dev: ORIGIN });
  const withFile = exported(fromFile);
  withheld(withFile, "from-environment-file", "host");
  // The printed report lists the variable among those with no value, and
  // gives the same reason as the JSON one.
  const printed = ok(cli(fromFile, ["export", "postman", "--suite", "orders", "--dry-run"])).stdout.split("\n");
  assert.ok(printed.some((line) => line.includes("host") && !line.includes("{{host}}")), "the variable is listed among those with no value");
  assert.ok(printed.some((line) => line.includes(withFile.report.base_url_variable.value.reason)), "the printed report gives the reason");

  // MIG-6-04: a globals file held it.
  const fromGlobals = project(t);
  ok(cli(fromGlobals, ["import", viaVariable, ...environmentFlags(folder, { "dev2.json": environment("Dev", [variable("tenant", "t-1")]), "g.postman_globals.json": globals([variable("host", ORIGIN)]) })]));
  assert.deepEqual(baseUrls(fromGlobals), { dev: ORIGIN });
  withheld(exported(fromGlobals), "from-globals-file", "host");

  // MIG-6-05: the collection held it, and the environment was pointed
  // elsewhere by hand afterwards. Neither host leaves.
  const moved = project(t);
  ok(cli(moved, ["import", spelled, "--environment-name", "dev"]));
  assert.equal(exported(moved).report.base_url_variable.value.written, true);
  const stack = json(moved, STACK);
  stack.environments.dev.baseUrl = OTHER;
  write(moved, STACK, stack);
  withheld(exported(moved), "stack-moved");
  // Pointed back, the value is written again: the rule reads what is there today.
  stack.environments.dev.baseUrl = ORIGIN;
  write(moved, STACK, stack);
  assert.deepEqual(baseVariable(exported(moved)), { key: "baseUrl", value: ORIGIN });

  // A suite saved to run against an environment the stack does not have, or
  // with no stack named, although the project has that stack and its record.
  const suite = json(moved, `${SUITES}/orders.json`), { stack: _named, ...stackless } = suite;
  const save = (document) => ok(cli(moved, ["suite", "save", "orders", write(moved, "orders.input.json", document)]));
  save({ ...suite, environment: "nowhere" });
  withheld(exported(moved), "not-configured");
  save(stackless);
  withheld(exported(moved), "no-stack");
  save(suite);
  assert.equal(exported(moved).report.base_url_variable.value.written, true);

  // MIG-6-06: a record written before import recorded the source.
  const record = json(moved, RECORD), entry = record.environments[0];
  const withRecord = (value) => { write(moved, RECORD, value); return exported(moved); };
  withheld(withRecord({ ...record, environments: record.environments.map(({ base_url: _since, ...rest }) => rest) }), "record-predates");
  // The same for a record that does not say which requests had that host.
  const { host_unknown: _list, ...listless } = record;
  withheld(withRecord(listless), "record-predates");
  // A record that is not what an import writes, or not about this stack or
  // this environment, gives nothing back either.
  withheld(withRecord("{"), "record-unreadable");
  withheld(withRecord({ ...record, stack: "billing" }), "record-unreadable");
  withheld(withRecord({ ...record, environments: [{ ...entry, base_url: { source: entry.base_url.source } }] }), "record-unreadable");
  withheld(withRecord({ ...record, environments: [{ ...entry, name: "staging" }] }), "environment-not-recorded");
  assert.deepEqual(baseVariable(withRecord(record)), { key: "baseUrl", value: ORIGIN }, "the record as the import wrote it gives the value back");
  // No record at all.
  rmSync(join(moved, RECORD));
  withheld(exported(moved), "no-record");

  // MIG-6-06: an import with no environment names no stack and leaves no record.
  const plain = project(t);
  ok(cli(plain, ["import", spelled, "--suite", "orders"]));
  assert.ok(!existsSync(join(plain, RECORD)));
  withheld(exported(plain), "no-stack");
});

test("MIG-6-07: where one environment's base URL came from its file and another's from the collection, a suite that runs against the first exports no value and one that runs against the second exports that environment's; once a later import resolves none for it, no value again", (t) => {
  const folder = downloads(t), root = project(t);
  const source = write(folder, "orders.json", collection([item("Ping", "GET", "{{host}}/ping", passes)], { variable: [{ key: "host", value: `${ORIGIN}/api` }] }));
  ok(cli(root, ["import", source, ...environmentFlags(folder, { "alpha.json": environment("Alpha", [variable("host", OTHER)]), "beta.json": environment("Beta", [variable("tenant", "t-1")]) })]));
  assert.deepEqual(baseUrls(root), { alpha: OTHER, beta: `${ORIGIN}/api` });
  assert.equal(json(root, STACK).default_environment, "alpha");

  // The suite names no environment, so it runs against the default, alpha.
  const againstAlpha = exported(root);
  withheld(againstAlpha, "from-environment-file", "host");
  assert.equal(againstAlpha.report.base_url_variable.value.environment, "alpha");

  // The same suite, saved to run against beta.
  ok(cli(root, ["suite", "save", "orders", write(root, "orders.input.json", { ...json(root, `${SUITES}/orders.json`), environment: "beta" })]));
  const againstBeta = exported(root);
  assert.deepEqual(againstBeta.report.base_url_variable, { name: "host", basis: "recorded", value: { written: true, stack: "orders", environment: "beta" } });
  assert.deepEqual(baseVariable(againstBeta), { key: "host", value: `${ORIGIN}/api` });
  assert.deepEqual(requestsIn(againstBeta.collection.item).map((entry) => entry.request.url.raw), ["{{host}}/ping"]);
  assert.ok(!againstBeta.file.includes("4011"), "the other environment's host, which came from its file, is not in the file");

  // A later import in which Beta's file defines the variable as a secret
  // resolves no base URL for beta and leaves the environment as it is. The
  // record then says so, and the host the earlier import took from the
  // collection is not given back on its word.
  ok(cli(root, ["import", source, ...environmentFlags(folder, { "alpha.json": environment("Alpha", [variable("host", OTHER)]), "beta.json": environment("Beta", [variable("host", `${OTHER}/beta`, "secret")]) })]));
  assert.deepEqual(baseUrls(root), { alpha: OTHER, beta: `${ORIGIN}/api` });
  assert.equal(recorded(root).beta, null);
  ok(cli(root, ["suite", "save", "orders", write(root, "orders.input.json", { ...json(root, `${SUITES}/orders.json`), environment: "beta" })]));
  withheld(exported(root), "no-base-url-resolved", "host");
});

test("MIG-6-08 and MIG-6-09: a base URL variable whose name the export uses for something else gets no value, and neither does a URL this rule does not write or one the credential guard objects to; the export still succeeds", (t) => {
  const folder = downloads(t), root = project(t);
  ok(cli(root, ["import", write(folder, "orders.json", collection([item("Ping", "GET", `${ORIGIN}/ping`, passes)])), "--environment-name", "dev"]));
  const suite = json(root, `${SUITES}/orders.json`), stack = text(root, STACK), record = text(root, RECORD);
  const saveWith = (headers) => ok(cli(root, ["suite", "save", "orders", write(root, "orders.input.json", { ...suite, requests: [{ ...suite.requests[0], headers }] })]));
  assert.equal(exported(root).report.base_url_variable.value.written, true);

  // MIG-6-08: a placeholder of the same name, which the export writes as
  // {{baseUrl}} in the header. A value would fill the header too.
  saveWith({ "X-Origin": "{baseUrl}" });
  const placeholder = exported(root);
  assert.equal(placeholder.report.base_url_variable.value.code, "name-shared");
  assert.deepEqual(baseVariable(placeholder), { key: "baseUrl", value: "" });
  assert.ok(!placeholder.file.includes("127.0.0.1"));
  // Text the suite runner sends as written and Postman reads as the variable.
  saveWith({ "X-Origin": "{{baseUrl}}/callback" });
  withheld(exported(root), "name-shared");
  // Without it, the value is back.
  saveWith({ "X-Origin": "plain" });
  assert.deepEqual(baseVariable(exported(root)), { key: "baseUrl", value: ORIGIN });

  // MIG-6-09. An import records no digest for a URL like these, because it
  // resolves none: they are in stack.json and in the record only when both
  // were written by hand. The first two are refused by the URL rule. The
  // third is an absolute URL the stack loader accepts, because it reads the
  // end of its path as a credential reference; the guard over the finished
  // file reads the same text as an inline credential and objects.
  const forged = (url) => {
    const document = JSON.parse(stack), facts = JSON.parse(record);
    document.environments.dev.baseUrl = url;
    facts.environments[0].base_url = { source: "collection", sha256: sha256(url) };
    write(root, STACK, document); write(root, RECORD, facts);
    const made = exported(root);
    assert.ok(!made.stderr.includes("EXPORT_SECRET_REFUSED"));
    withheld(made, "url-not-written");
    assert.equal(made.report.counts.written, 1, "the request is still written");
  };
  forged(`${ORIGIN}/{{tenant}}`);
  forged(`${ORIGIN}/v1?`);
  forged(`${ORIGIN}/v1~${["bearer", "ORDERS_TOKEN"].join(":")}`);
});

// --- a request the collection gave no host ---------------------------------------
//
// A value on the base URL variable reaches every request written under it,
// and an environment's base URL reaches every step with a relative path. A
// request whose URL opens with a variable nothing gives a value, is empty or
// is a bare word has a relative path too, and the collection never said where
// it goes. These tests ask what an import makes of it, what a run sends, and
// what the way back gives it.

const execFileAsync = promisify(execFile);
// A run talks to a server in this process, so the command must not block it.
async function cliAsync(root, args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", timeout: 40000, env: cleanEnv() });
    return { status: 0, stdout, stderr };
  } catch (error) { return { status: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }; }
}
// A loopback API that answers every request and remembers each one it was sent.
async function api(t) {
  const seen = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => { seen.push(`${request.method} ${request.url.split("?")[0]}`); response.writeHead(200, { "content-type": "application/json" }); response.end('{"ok":true}'); });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  return { seen, origin: `http://127.0.0.1:${server.address().port}` };
}
const stepIds = (root) => existsSync(join(root, SUITES, "orders.json")) ? json(root, `${SUITES}/orders.json`).requests.map((step) => step.id) : [];
const savedReferences = (root) => everyFile(root, ".sannr/requests").map((file) => file.slice(".sannr/requests/".length, -".json".length)).sort();
/** Everything the project can send: the suite, and each saved request. Returns what arrived. */
async function sendEverything(root, server) {
  const from = server.seen.length;
  if (stepIds(root).length) await cliAsync(root, ["suite", "run", "orders", "--json"]);
  for (const reference of savedReferences(root)) {
    const inputs = `.sannr/stacks/orders/local/requests/${reference}.inputs.json`;
    await cliAsync(root, ["saved", "run", reference, ...(existsSync(join(root, inputs)) ? ["--inputs-file", inputs] : [])]);
  }
  return server.seen.slice(from).sort();
}
/**
 * One collection: two requests on the host it spells out (Ping, and List
 * regions, which never has a test) and one, Loose, that it gives no host.
 * Imported with an environment, run, exported, imported into a fresh project
 * and run again.
 */
async function looseRequest(t, { url, method = "GET", tested, flags }) {
  const server = await api(t), folder = downloads(t), one = project(t), two = project(t);
  const source = write(folder, "orders.postman_collection.json", collection([
    item("Ping", "GET", `${server.origin}/ping`, tested ? passes : undefined), item("List regions", "GET", `${server.origin}/regions?page=2`),
    { name: "Loose", request: { method, header: [], url }, ...(tested ? { event: passes } : {}) }]));
  const environmentArguments = flags(folder);

  // Not a step and not a saved request. It is in the todo file, and the
  // import report names it with its code.
  const imported = ok(cli(one, ["import", source, ...environmentArguments]));
  const first = { steps: stepIds(one), saved: savedReferences(one) };
  assert.deepEqual(first, tested ? { steps: ["ping"], saved: ["orders/list-regions"] } : { steps: [], saved: ["orders/list-regions", "orders/ping"] });
  assert.ok(json(one, `${SUITES}/orders.todo.json`).some((entry) => entry.id === "loose"));
  assert.ok(imported.stdout.split("\n").some((line) => line.includes("loose") && line.includes("IMPORT_REQUEST_HOST_UNKNOWN")), "the import report names it with its code");
  assert.deepEqual(json(one, RECORD).host_unknown, ["loose"]);
  assert.deepEqual(baseUrls(one), { dev: server.origin });

  // Nothing sends it: what arrives is the two requests that have the host.
  assert.deepEqual(await sendEverything(one, server), ["GET /ping", "GET /regions"]);

  // The export writes the host, leaves the request out and names it.
  const made = exported(one);
  assert.deepEqual(baseVariable(made), { key: "baseUrl", value: server.origin });
  assert.deepEqual(requestsIn(made.collection.item).map((entry) => entry.name).sort(), ["list-regions", "ping"]);
  assert.ok(made.report.collection_losses.some((loss) => loss.reason.includes("loose")), "the export report names the request it leaves out");

  // The way back: the same steps and saved requests, and the same on the wire.
  ok(cli(two, ["import", join(one, "orders.exported.json"), ...environmentArguments]));
  assert.deepEqual({ steps: stepIds(two), saved: savedReferences(two) }, first);
  assert.deepEqual(await sendEverything(two, server), ["GET /ping", "GET /regions"]);
  return { source };
}
const named = () => ["--environment-name", "dev"];
// An environment export that defines a variable, and not the one any URL opens with.
const fileWithoutBaseUrl = (folder) => ["--environment-file", write(folder, "dev.postman_environment.json", environment("Dev", [variable("tenant", "t-1")]))];

test("MIG-6-11: a request under {{baseUrl}}, which nothing gives a value, beside a spelled-out host is not a step and not a saved request, nothing sends it, and the exported file with the host written leaves it out", async (t) => {
  const url = { raw: "{{baseUrl}}/other/7" }, sources = [];
  for (const tested of [true, false]) for (const flags of [named, fileWithoutBaseUrl]) sources.push((await looseRequest(t, { url, method: "DELETE", tested, flags })).source);

  // With no environment an import is what it was: the request with a test is
  // a step, and no host is attached to anything.
  const plain = project(t);
  ok(cli(plain, ["import", sources[0], "--suite", "orders"]));
  assert.deepEqual(stepIds(plain), ["ping", "loose"]);
});

test("MIG-6-12: a request whose URL names no host at all, an empty URL or a bare word, beside a spelled-out host is treated the same", async (t) => {
  for (const url of [{ raw: "" }, "status"]) for (const tested of [true, false]) await looseRequest(t, { url, tested, flags: named });
});

test("MIG-6 export, a request with no host of its own: where the import still attaches one, the export leaves it out when it writes the host, writes it as before when it writes none, and a person's own steps are theirs", (t) => {
  const folder = downloads(t), root = project(t);
  // One variable opens most URLs. Alpha's file defines it, Beta's does not and
  // takes the collection's value, so the import has a base URL variable and
  // attaches requests as it did. Two requests name no host; one names another.
  const source = write(folder, "orders.json", collection([item("Ping", "GET", "{{host}}/ping", passes), item("Status", "GET", "/status", passes), item("Health", "GET", "health"),
    item("List", "GET", "{{host}}/orders"), item("Elsewhere", "GET", `${OTHER}/elsewhere`, passes)], { variable: [{ key: "host", value: ORIGIN }] }));
  ok(cli(root, ["import", source, ...environmentFlags(folder, { "alpha.json": environment("Alpha", [variable("host", `${OTHER}/alpha`)]), "beta.json": environment("Beta", [variable("tenant", "t-1")]) })]));
  assert.deepEqual(stepIds(root), ["ping", "status"], "with a base URL variable the import attaches requests as before");
  assert.deepEqual(json(root, RECORD).host_unknown, ["status", "health"]);
  const suite = json(root, `${SUITES}/orders.json`), [ping, status] = suite.requests;
  const save = (document) => ok(cli(root, ["suite", "save", "orders", write(root, "orders.input.json", document)]));
  const written = (made) => requestsIn(made.collection.item).map((entry) => entry.name);
  const leftOut = (made) => made.report.items.filter((entry) => entry.status === "left-out").map((entry) => entry.id);

  // Against alpha, whose host came from its file: no value, and every request
  // is written as before.
  const againstAlpha = exported(root);
  withheld(againstAlpha, "from-environment-file", "host");
  assert.deepEqual(written(againstAlpha), ["ping", "status", "health", "list"]);

  // Against beta the host is the collection's and is written. The two
  // requests the collection gave no host are left out, named and counted.
  save({ ...suite, environment: "beta" });
  const againstBeta = exported(root);
  assert.deepEqual(baseVariable(againstBeta), { key: "host", value: ORIGIN });
  assert.deepEqual(againstBeta.report.base_url_variable.value, { written: true, stack: "orders", environment: "beta", requests_left_out: 2 });
  assert.deepEqual(written(againstBeta), ["ping", "list"]);
  assert.deepEqual(leftOut(againstBeta), ["status", "health"]);
  assert.equal(againstBeta.report.counts.left_out, 2);
  assert.ok(againstBeta.report.items.filter((entry) => entry.status === "left-out").every((entry) => entry.losses[0].reason.length > 0));

  // A step a person adds with a relative path is not on the import's list, and
  // a listed step they give an absolute URL or another stack is no longer
  // under the variable: all three are written, beside the value.
  save({ ...suite, environment: "beta", requests: [ping, { ...status, path: `${OTHER}/status` }, { id: "by-hand", method: "GET", path: "/mine", expect: [{ status: 200 }] }] });
  const placed = exported(root);
  assert.deepEqual(written(placed), ["ping", "status", "by-hand", "list"]);
  assert.deepEqual(leftOut(placed), ["health"]);
  save({ ...suite, environment: "beta", requests: [ping, { ...status, stack: "billing" }] });
  assert.deepEqual(leftOut(exported(root)), ["health"]);

  // When nothing else is under the variable there is no request to write the
  // host for: the requests are written as before, with no value, and the
  // reason counts them.
  save({ ...suite, environment: "beta", requests: [status] });
  write(root, `${SUITES}/orders.todo.json`, JSON.stringify(json(root, `${SUITES}/orders.todo.json`).filter((entry) => entry.id === "health")));
  const alone = exported(root);
  withheld(alone, "request-host-unknown", "host");
  assert.equal(alone.report.base_url_variable.value.requests, 2);
  assert.deepEqual(written(alone), ["status", "health"]);
});

test("MIG-6-10: a collection with two hosts keeps its hosts in the request URLs and has no base URL variable to give a value to", (t) => {
  const folder = downloads(t), root = project(t);
  ok(cli(root, ["import", write(folder, "orders.json", collection([item("Ping", "GET", `${ORIGIN}/ping`, passes), item("Status", "GET", `${OTHER}/status`, passes), item("Regions", "GET", `${ORIGIN}/regions`, passes)])), "--environment-name", "dev"]));
  const made = exported(root);
  assert.equal(made.collection.variable, undefined);
  assert.deepEqual(requestsIn(made.collection.item).map((entry) => entry.request.url.raw), [`${ORIGIN}/ping`, `${OTHER}/status`, `${ORIGIN}/regions`]);
  assert.equal(made.report.base_url_variable.value.written, false);
  assert.equal(made.report.base_url_variable.value.code, "not-used");

  // A request with no host in such a collection was already left in the todo
  // file, and keeps the one reason it had.
  const withLoose = JSON.parse(ok(cli(project(t), ["import", write(folder, "loose.json", collection([item("Ping", "GET", `${ORIGIN}/ping`, passes), item("Status", "GET", `${OTHER}/status`, passes), item("Loose", "GET", "/loose", passes)])),
    "--environment-name", "dev", "--json"])).stdout);
  assert.deepEqual(withLoose.suite.requests.map((step) => step.id), ["ping", "status"]);
  assert.deepEqual(withLoose.report.saved_requests.items.find((entry) => entry.id === "loose").reasons, ["IMPORT_REQUEST_HOST_VARIABLE"]);
});
