// Postman test scripts through `sannr import`: what translates, what chains,
// what is left for a person or an agent, and how that remainder is listed.
//
//   node --test --test-timeout=60000 test/import-postman-scripts.test.mjs
//
// Every collection here is synthetic and built in this file. Each test drives
// the installed command, because the claim is about what an import writes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { runAssertions } from "../lib/assertions.mjs";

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
