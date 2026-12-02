// Postman test scripts through `sannr import`: what translates, what chains,
// what is left for a person or an agent, and how that remainder is listed.
//
//   node --test --test-timeout=60000 test/import-postman-scripts.test.mjs
//
// Every collection here is synthetic and built in this file. Each test drives
// the installed command, because the claim is about what an import writes.

import './helpers/isolated-home.mjs';
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { OPERATORS, runAssertions } from "../lib/assertions.mjs";
import { SUITE_DIR } from "../lib/suites.mjs";
import { secretIn } from "../lib/verdicts.mjs";

const CLI = resolve("bin/cli.mjs");
const SCHEMA = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";

// A project of its own, so a written suite can never land in this checkout.
function project(t) {
  const root = mkdtempSync(join(tmpdir(), "import-postman-scripts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}
// A run talks to a server in this process, so the command must not block it.
const execFileAsync = promisify(execFile);
async function cliAsync(root, args, extraEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("API_")));
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", timeout: 30000,
      env: { ...env, NO_COLOR: "1", API_USAGE_LOG: "/dev/null", API_CONTEXT_OFF: "1", API_EVIDENCE: join(root, "evidence"), ...extraEnv } });
    return { status: 0, stdout, stderr };
  } catch (error) { return { status: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }; }
}
function cli(root, args, extraEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("API_")));
  return spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", timeout: 30000, env: { ...env, NO_COLOR: "1", ...extraEnv } });
}
function writeCollection(root, collection, name = "collection.json") {
  const file = join(root, name);
  writeFileSync(file, JSON.stringify(collection, null, 2));
  return file;
}
const testEvent = (...lines) => ({ listen: "test", script: { type: "text/javascript", exec: lines } });
const steps = (preview) => [...preview.suite.requests, ...preview.todo];

test("a typed emptiness or length check imports as one exact clause, and its near misses stay quarantined by name", (t) => {
  const root = project(t);
  const source = writeCollection(root, { info: { name: "Typed checks", schema: SCHEMA }, item: [{
    name: "List things", request: { method: "GET", url: "https://fixture.invalid/things" },
    event: [testEvent(
      'pm.test("list shape", function () {',
      "  const body = pm.response.json();",
      "  pm.response.to.have.status(200);",
      '  pm.expect(body.items).to.be.an("array").that.is.not.empty;',
      '  pm.expect(body.name).to.be.a("string").and.to.have.lengthOf.at.least(1, "name is set");',
      '  pm.expect(body).to.have.property("meta").that.is.an("object").and.not.empty;',
      '  pm.expect(body.pair).to.exist.and.to.be.an("array").with.lengthOf(2);',
      '  pm.expect(body.tags).to.be.an("array");',
      "  pm.expect(body.tags).to.have.lengthOf.at.least(1);",
      // Near misses of the same shapes: an inclusive comparison, emptiness
      // with no type in sight, and a minimum the suite cannot spell.
      "  pm.expect(body.count).to.be.at.least(0);",
      "  pm.expect(body.label).to.exist.and.to.not.be.empty;",
      "  pm.expect(body.items).to.have.lengthOf.at.least(2);",
      // A refused assertion does not cost the statements after it.
      "  pm.expect(body.id).to.exist;",
      "});",
    )] }] });
  const result = cli(root, ["import", source, "--suite", "typed", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const preview = JSON.parse(result.stdout);
  const expect = preview.suite.requests[0].expect;
  assert.deepEqual(expect, [
    { status: 200 },
    { json: "items", type: "array", not_equals: [] },
    { json: "name", type: "string", not_equals: "" },
    { json: "meta", type: "object", not_equals: {} },
    { json: "pair", type: "array", length: 2 },
    { json: "tags", type: "array" },
    { json: "tags", type: "array", not_equals: [] },
    { json: "id", exists: true },
  ]);
  assert.equal(preview.report.counts.assertions_translated, 8);

  // The three near misses are named, each for its own reason, and none of
  // them left a clause behind.
  const quarantined = preview.report.counts.scripts_quarantined;
  assert.equal(quarantined.length, 3);
  assert.equal(preview.report.counts.scripts_needing_manual_conversion, 3);
  assert.equal(new Set(quarantined.map((entry) => entry.reason)).size, 3);
  assert.ok(quarantined.every((entry) => entry.script.endsWith("list shape") && entry.reason));
  assert.ok(!expect.some((clause) => clause.json === "count" || clause.json === "label"));

  // Exact means the clause is red and green on the same responses as the
  // statement it came from. Each row breaks one source assertion at its edge.
  const good = { items: [1], name: "n", meta: { a: 1 }, pair: [1, 2], tags: ["t"], id: 7 };
  const failures = (body) => runAssertions(expect, { status: 200, headers: {}, body }).failed;
  assert.equal(failures(good), 0);
  for (const [field, value, failed] of [
    ["items", [], 1], ["items", "x", 1], ["items", { 0: 1 }, 1],
    ["name", "", 1], ["name", 7, 1],
    ["meta", {}, 1], ["meta", [1], 1],
    ["pair", [1], 1], ["pair", "ab", 1],
    ["tags", [], 1], ["tags", "t", 2],
  ]) assert.equal(failures({ ...good, [field]: value }), failed, `${field} = ${JSON.stringify(value)}`);
});

test("a stored response field reaches the later request that uses it, and only when nothing else could change it", async (t) => {
  const root = project(t);
  // The fixture API issues an identifier nobody can guess and records what it is asked for.
  const issued = `thing-${randomUUID()}`, seen = [];
  const api = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    req.resume();
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/things") return send(201, { id: issued, name: "a" });
      if (req.method === "GET" && req.url === `/things/${issued}`) return send(200, { id: issued });
      return send(404, { error: "no such thing" });
    });
  });
  await new Promise((done) => api.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => api.close(done)));

  const chain = (edit = () => {}) => {
    const collection = { info: { name: "Chain", schema: SCHEMA }, item: [
      { name: "Create thing", request: { method: "POST", url: "{{baseUrl}}/things", body: { mode: "raw", raw: '{"name":"a"}' } },
        event: [testEvent(
          'pm.test("created", function () {',
          "  pm.response.to.have.status(201);",
          "  const created = pm.response.json();",
          '  pm.collectionVariables.set("thingId", created.id);',
          "});")] },
      { name: "Read thing", request: { method: "GET", url: "{{baseUrl}}/things/{{thingId}}" },
        event: [testEvent('pm.test("found", function () { pm.response.to.have.status(200); });')] },
    ] };
    edit(collection);
    return collection;
  };
  const preview = (collection, name) => {
    const result = cli(root, ["import", writeCollection(root, collection, `${name}.json`), "--suite", name, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  const chained = preview(chain(), "chain");
  assert.deepEqual(chained.suite.requests.map((step) => [step.id, step.path, step.capture ?? null]),
    [["create-thing", "/things", { thingId: "id" }], ["read-thing", "/things/{thingId}", null]]);
  assert.equal(chained.report.counts.scripts_needing_manual_conversion, 0);

  // The imported suite, run as written: the second request carries the first one's answer.
  const written = cli(root, ["import", join(root, "chain.json"), "--suite", "chain"]);
  assert.equal(written.status, 0, written.stderr);
  const ran = await cliAsync(root, ["suite", "run", "chain", "--json"], { API_BASE_URL: `http://127.0.0.1:${api.address().port}` });
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.deepEqual(seen, ["POST /things", `GET /things/${issued}`]);

  // Anything but a direct response field, a second writer, or a script that
  // picks the next request: no capture, the write stays quarantined, and the
  // later request stays in the todo file with its variable unresolved.
  for (const [name, edit] of [
    ["computed", (c) => { c.item[0].event[0].script.exec[3] = '  pm.collectionVariables.set("thingId", created.id + "-copy");'; }],
    ["second-writer", (c) => { c.item[1].event.push({ listen: "prerequest", script: { exec: ['pm.collectionVariables.set("thingId", "fixed");'] } }); }],
    ["reordered", (c) => { c.item[0].event[0].script.exec.push('postman.setNextRequest("Read thing");'); }],
  ]) {
    const out = preview(chain(edit), name);
    assert.ok(steps(out).every((step) => !step.capture), name);
    assert.deepEqual(out.todo.map((step) => [step.id, step.path]), [["read-thing", "/things/{{thingId}}"]], name);
    assert.ok(out.report.counts.scripts_quarantined.some((entry) => entry.script.includes("thingId")), name);
  }
});

test("an import still runs no script, promotes no request without an assertion, and writes the same bytes twice", (t) => {
  const root = project(t);
  const marker = join(root, "script-ran");
  const touch = `require("fs").writeFileSync(${JSON.stringify(marker)}, "x");`;
  const source = writeCollection(root, { info: { name: "Honest", schema: SCHEMA }, event: [{ listen: "prerequest", script: { exec: [touch] } }], item: [
    // Stores a field and asserts nothing: a capture alone must not make it runnable.
    { name: "Create thing", request: { method: "POST", url: "https://fixture.invalid/things", body: { mode: "raw", raw: '{"name":"a"}' } },
      event: [{ listen: "prerequest", script: { exec: [touch] } }, testEvent(touch, 'pm.collectionVariables.set("thingId", pm.response.json().id);')] },
    { name: "Read thing", request: { method: "GET", url: "https://fixture.invalid/things/{{thingId}}" },
      event: [testEvent('pm.test("found", function () { pm.response.to.have.status(200); });')] },
    { name: "List things", request: { method: "GET", url: "https://fixture.invalid/things" },
      event: [testEvent(touch, 'pm.test("listed", function () { pm.expect(pm.response.json().items).to.be.an("array").that.is.not.empty; });')] },
  ] });
  const first = cli(root, ["import", source, "--suite", "honest", "--json"]);
  assert.equal(first.status, 0, first.stderr);
  const preview = JSON.parse(first.stdout);
  assert.deepEqual(preview.suite.requests.map((step) => step.id), ["list-things"]);
  assert.ok(preview.suite.requests.every((step) => step.expect.length > 0));
  assert.deepEqual(preview.todo.map((step) => [step.id, Boolean(step.expect?.length), step.capture ?? null]),
    [["create-thing", false, null], ["read-thing", true, null]]);
  assert.equal(cli(root, ["import", source, "--suite", "honest", "--json"]).stdout, first.stdout);

  const files = () => Object.fromEntries(readdirSync(join(root, SUITE_DIR)).sort().map((name) => [name, readFileSync(join(root, SUITE_DIR, name), "utf8")]));
  assert.equal(cli(root, ["import", source, "--suite", "honest"]).status, 0);
  const written = files();
  assert.equal(cli(root, ["import", source, "--suite", "honest"]).status, 0);
  assert.deepEqual(files(), written);
  assert.equal(cli(root, ["import", "conversions", source, "--suite", "honest"]).status, 0);
  assert.equal(existsSync(marker), false, "a collection script was executed");
});

test("after an import, one command lists every quarantined script with its place in the source and prints nothing from a script", (t) => {
  const root = project(t);
  // Secret-shaped by the product's own detector, and synthetic.
  const planted = "sk-live-FIXTURE-NOT-REAL";
  assert.ok(secretIn(planted));
  const collection = { info: { name: "Leftovers", schema: SCHEMA },
    event: [{ listen: "prerequest", script: { exec: [`pm.variables.set("stamp", "${planted}" + Date.now());`] } }],
    item: [{ name: "Reports", item: [
      { name: "List reports", request: { method: "GET", url: "https://fixture.invalid/reports" },
        event: [
          { listen: "prerequest", script: { exec: [`const key = "${planted}";`, 'pm.variables.set("signature", key);'] } },
          testEvent(
            'pm.test("reports", function () {',
            "  const body = pm.response.json();",
            "  pm.response.to.have.status(200);",
            `  pm.expect(body.count).to.be.at.least(1, "${planted}");`,
            "  body.items.forEach(function (item) {",
            `    pm.expect(item.owner).to.not.eql("${planted}");`,
            "  });",
            "});",
            `pm.collectionVariables.set("label", "${planted}" + pm.response.json().id);`),
        ] },
      { name: "Health", request: { method: "GET", url: "https://fixture.invalid/health" },
        event: [testEvent('pm.test("up", function () { pm.response.to.have.status(200); });')] },
    ] }] };
  const source = writeCollection(root, collection);
  const list = (...flags) => {
    const result = cli(root, ["import", "conversions", source, "--suite", "leftovers", ...flags]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(planted) && !result.stderr.includes(planted), "a literal from a script reached the listing");
    return result.stdout;
  };

  const before = JSON.parse(list("--json"));
  assert.equal(before.source.saved_import, "none");
  assert.equal(cli(root, ["import", source, "--suite", "leftovers"]).status, 0);
  const packet = JSON.parse(list("--json"));
  assert.equal(packet.source.saved_import, "matches");

  // Every quarantined script, once: the collection script, the request's
  // pre-request script, the inclusive comparison, the loop and the computed write.
  assert.deepEqual(packet.conversions.map((entry) => [entry.item, entry.step, entry.event, entry.kind]), [
    [null, null, "prerequest", "setup"],
    ["reports/list-reports", "suite", "prerequest", "setup"],
    ["reports/list-reports", "suite", "test", "assertion"],
    ["reports/list-reports", "suite", "test", "control"],
    ["reports/list-reports", "suite", "test", "variable"],
  ]);
  assert.ok(packet.conversions.every((entry) => entry.reason && entry.source.sha256));
  // A pointer and a line range are enough to open the statement in the source.
  const at = (entry) => {
    let node = collection;
    for (const part of entry.source.pointer.split("/").slice(1)) node = node[part];
    return node.slice(entry.source.lines[0] - 1, entry.source.lines[1]).join("\n");
  };
  assert.match(at(packet.conversions[0]), /^pm\.variables\.set\("stamp"/);
  assert.match(at(packet.conversions[2]), /^\s*pm\.expect\(body\.count\)\.to\.be\.at\.least/);
  assert.match(at(packet.conversions[3]), /^\s*body\.items\.forEach[\s\S]*\}\);$/);
  assert.match(at(packet.conversions[4]), /^pm\.collectionVariables\.set\("label"/);
  // The constructs it offers are the ones the runner has.
  assert.deepEqual(Object.keys(packet.constructs.operators).sort(), Object.keys(OPERATORS).sort());
  assert.ok(packet.constructs.step.capture && packet.not_expressible.length > 0);

  // The same listing for a person, and a changed source is called out.
  const human = list();
  for (const entry of packet.conversions) assert.ok(human.includes(entry.source.pointer) && human.includes(entry.reason));
  collection.item[0].item.pop();
  writeCollection(root, collection);
  assert.equal(JSON.parse(list("--json")).source.saved_import, "differs");
  assert.deepEqual(readdirSync(root).filter((name) => !name.startsWith(".")).sort(), ["collection.json"]);
});
