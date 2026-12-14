import './helpers/isolated-home.mjs';
import { LAYOUT } from "../lib/layout.mjs";
// Setup specimens use disposable projects and execute no API requests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, } from "node:fs";
import { writeFileSync } from "./helpers/layout-fixture.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CONTEXT_FILE, MAX_CONTEXT_BYTES, emptyContext, readContract, saveContext } from "../lib/context.mjs";
import { HOME_ENV_NAME, CONTEXT_BASENAME } from "../lib/brand.mjs";
import { planSetupContract } from "../lib/setup-contract.mjs";
import { stackCatalog } from "../lib/stacks.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "start-boundary-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), home = join(base, "home");
  mkdirSync(root); mkdirSync(home);
  execFileSync("git", ["init", "-q"], { cwd: root });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("API_") || key === HOME_ENV_NAME) delete env[key];
  Object.assign(env, { HOME: home, [HOME_ENV_NAME]: join(home, "registry") });
  return { base, root, env };
}
const contract = (count) => JSON.stringify({ openapi: "3.0.0", info: { title: "Bound fixture", version: "1" },
  paths: Object.fromEntries(Array.from({ length: count }, (_, i) => [`/inventory/collection/items/category/${i}`, { get: {} }])) });
function startWithin(f, timeout, ...args) {
  return spawnSync(process.execPath, [join(ROOT, "bin", "cli.mjs"), "start", ...args],
    { cwd: f.root, env: f.env, encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 });
}
const start = (f, ...args) => startWithin(f, 30_000, ...args);
// Stops a measured start that never ends: more than four times the slowest
// hosted reading of the 70,000-operation start (25.4 seconds). It is a guard
// against a hang, not a statement about speed. A start past its 30 seconds is
// not stopped there: it runs on, and one that ends before this guard prints
// its seconds, its CPU seconds and the ratio before the test fails. One the
// guard stops prints its seconds alone.
const HANG_GUARD_MS = 120_000;
// Loaded into a measured start before the CLI: at exit the process writes the
// CPU time it used (user and system, every thread, and none of its child
// processes) to the file the test names.
const CPU_AT_EXIT = `data:text/javascript,${encodeURIComponent(`import { writeFileSync } from "node:fs";
process.on("exit", () => { const used = process.cpuUsage(); writeFileSync(process.env.TEST_START_CPU_FILE, String(used.user + used.system)); });`)}`;
// One start over a contract of `operations` paths in a project of its own:
// wall seconds measured here, CPU seconds reported by the start itself.
function measuredStart(t, operations) {
  const f = fixture(t), cpuFile = join(f.base, "cpu-microseconds");
  writeFileSync(join(f.root, "openapi.json"), contract(operations));
  const began = performance.now();
  const result = spawnSync(process.execPath, ["--import", CPU_AT_EXIT, join(ROOT, "bin", "cli.mjs"), "start"],
    { cwd: f.root, env: { ...f.env, TEST_START_CPU_FILE: cpuFile }, encoding: "utf8", timeout: HANG_GUARD_MS, maxBuffer: 64 * 1024 * 1024 });
  const seconds = (performance.now() - began) / 1000;
  const cpu = existsSync(cpuFile) ? Number(readFileSync(cpuFile, "utf8")) / 1e6 : NaN;
  return { f, result, seconds, cpu };
}

test("AH-2 legacy context writes obey the same byte bound as extended contexts", t => {
  const f = fixture(t);
  const original = emptyContext({ name: "Bound fixture" });
  saveContext(f.root, original);
  const before = readFileSync(join(f.root, CONTEXT_FILE), "utf8");
  const oversized = { ...original, notes: "x".repeat(MAX_CONTEXT_BYTES) };
  assert.throws(() => saveContext(f.root, oversized), { code: "CONTEXT_CAPACITY_REACHED" });
  assert.equal(readFileSync(join(f.root, CONTEXT_FILE), "utf8"), before);
});

test("AH-2 start refuses a near-capacity context before writing any agent wiring", t => {
  const f = fixture(t), path = join(f.root, "openapi.json");
  writeFileSync(path, contract(1));
  const ctx = emptyContext({ name: "Bound fixture", contractPath: "openapi.json",
    contractDigest: readContract(path).digest });
  ctx.fixture_padding = "";
  ctx.fixture_padding = "x".repeat(MAX_CONTEXT_BYTES - 20 - Buffer.byteLength(`${JSON.stringify(ctx, null, 2)}\n`));
  saveContext(f.root, ctx);
  const file = join(f.root, CONTEXT_FILE), before = readFileSync(file);
  assert.equal(before.length, MAX_CONTEXT_BYTES - 20);
  const result = start(f, "--json");
  assert.equal(result.status, 1);
  assert.deepEqual(readFileSync(file), before);
  for (const output of [".mcp.json", ".codex/config.toml", "AGENTS.md", "CLAUDE.md"])
    assert.equal(existsSync(join(f.root, output)), false, `${output} must not be partially installed`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.setup.context.problem.code, "CONTEXT_CAPACITY_REACHED");
  assert.equal(report.setup.wiring.state, "blocked");
});

// A count, not a clock: a preload wraps createHash and counts the hashes asked
// for from inside inspectNoteHistory. A start inspects every operation's note
// history about eleven times, and an operation with no notes has the same
// empty history each time, whose two digests are computed once per process.
test("one start hashes no note history for operations that have no notes", t => {
  const f = fixture(t), preload = join(f.base, "count-history-hashes.mjs"), counts = join(f.base, "history-hashes.json");
  writeFileSync(join(f.root, "openapi.json"), contract(2_000));
  writeFileSync(preload, `import crypto from 'node:crypto';
    import { writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const create = crypto.createHash; let hashes = 0, inspecting = 0;
    crypto.createHash = function (...args) {
      hashes += 1;
      if (new Error().stack.includes('inspectNoteHistory')) inspecting += 1;
      return create.apply(this, args);
    };
    syncBuiltinESMExports();
    process.on('exit', () => writeFileSync(${JSON.stringify(counts)}, JSON.stringify({ hashes, inspecting })));`);
  const counted = (...args) => {
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, ...args],
      { cwd: f.root, env: f.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(readFileSync(counts, "utf8"));
  };
  // The counter sees a history that does need hashing, so a zero below is a
  // measurement and not a counter that matches nothing.
  const noted = counted("--input-type=module", "--eval",
    `const { inspectNoteHistory } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "lib/note-history.mjs")).href)});
     inspectNoteHistory({ notes: ["A saved note."] });`);
  assert.ok(noted.inspecting > 0, "a history with a note is hashed where the counter can see it");
  const started = counted(join(ROOT, "bin", "cli.mjs"), "start");
  t.diagnostic(`2000-operation start: ${started.inspecting} hashes inside note-history inspection, ${started.hashes} hashes in all`);
  assert.equal(started.inspecting, 0);
  // The count above reads stack frames. This one does not: hashing a history for
  // each operation took 22 hashes an operation, and the whole start asks for 60.
  assert.ok(started.hashes < 2_000, `a start over 2000 operations asked for ${started.hashes} hashes in all`);
  // The digest every operation was saved with is still the empty history's.
  const selected = stackCatalog(f.root).stacks[0];
  const ctx = JSON.parse(readFileSync(join(selected.folder, CONTEXT_BASENAME), "utf8"));
  assert.equal(Object.keys(ctx.operations).length, 2_000);
  const empty = `sha256:${createHash("sha256").update('{"note_replacements":[],"notes":[],"notes_provenance":[],"notes_superseded":[],"v":1}').digest("hex")}`;
  for (const entry of Object.values(ctx.operations)) assert.equal(entry.note_integrity.digest, empty);
});

test("AH-2 static inventory hashes the live contract once for all operation confidence rows", t => {
  const f = fixture(t), path = join(f.root, "openapi.json");
  writeFileSync(path, contract(3));
  const ctx = emptyContext({ name: "Bound fixture", contractPath: "openapi.json" });
  for (let i = 0; i < 3; i++) ctx.operations[`GET /inventory/collection/items/category/${i}`] = { verified_at: null };
  saveContext(f.root, ctx);
  const script = `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readFileSync; let reads = 0;
    fs.readFileSync = function (...args) {
      if (new Error().stack.includes('liveContractDigest')) reads += 1;
      return read.apply(this, args);
    };
    syncBuiltinESMExports();
    const { buildMapModel } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "lib/map.mjs")).href)});
    await buildMapModel(${JSON.stringify(f.root)}, { execute: false });
    console.log(reads);`;
  const count = execFileSync(process.execPath, ["--input-type=module", "--eval", script],
    { cwd: f.root, env: f.env, encoding: "utf8" }).trim();
  assert.equal(Number(count), 1);
});

// What the 70,000-operation test bounds: a ratio of CPU time (December 5,
// 2026) and, beside it again, 30 seconds of wall clock (December 9, 2026).
//
// The test first gave that start 30 seconds of wall clock and nothing else. On
// hosted ubuntu-latest on December 5 the same bytes read 13.9 to 25.4 seconds
// within one evening (15.5 to 25.4 on Node 22, 13.9 to 22.7 on Node 24; 5 to 6
// seconds on a laptop then), because the reading follows the pace of the
// runner the job happens to draw. A number of seconds near enough to those
// readings to notice a change was near enough to fail a release build on a
// slow runner, so that day the ratio took its place.
//
// The ratio compares the start with itself: the CPU time of the
// 70,000-operation start against the CPU time of a 5,000-operation start
// measured before it and again after it, in the same test on the same machine.
// The slower of the two comparison starts is the one used, so a machine that
// slowed down while the large start ran does not read as a costlier start.
//
// Hosted ubuntu-latest readings of that ratio on December 5 (ci.yml with
// `full`, runs 47614935203, 47616621018 and 47618097335), each lane's two
// values, against the comparison start before and the one after:
//   Node 22: 7.92 and 7.53; 7.56 and 7.64; 7.71 and 7.56
//   Node 24: 7.45 and 8.09; 7.95 and 8.12; 9.07 and 8.51
// while the large start itself took 12.5 to 24.6 seconds of wall clock on those
// lanes. A laptop (macOS arm64, Node 26) reads 7.4 to 8.5.
//
// Why 18. Work that is the same for every operation, however much of it, is
// 14 times as much in the large start as in the small one (70,000 over 5,000;
// 7.3 for work done only on the 36,734 operations the storage limit keeps).
// So by that arithmetic no slower machine, slower Node or costlier operation
// reads over 14 by itself. CPU time reads a little over the arithmetic for
// work that makes strings: on a laptop on December 9, extra serializations in
// every operation cost 1.03 to 1.17 times as much CPU an operation in the
// large start as in the small one (ten readings; extra arithmetic, 0.97 to
// 1.02 in seven), and starts made 13 to 28 times as long that way read 13.0
// to 14.8. So a costlier operation by itself reads up to about 15, and the
// bound must stay well above that. 18 is also about twice the highest of the
// twelve readings above (9.07).
//
// What the ratio notices: a step whose cost grows with the square of the
// operations. On a laptop on December 5 one such step that made the large
// start 22 seconds long, which the 30-second bound passed there, read 20.9,
// and a milder one (17 to 19 seconds) was at the line: two runs read 17.4 and
// 18.9. #41 then made the unchanged start cheaper (2.5 to 2.9 seconds on that
// laptop). The same two steps now read 25.6 and 21.5 to 22.4, and the line is
// a start of 9 to 10 seconds (two runs read 18.3 and 18.0). Before and after,
// that is a start three to four times as long as the unchanged one.
//
// What the ratio does not notice, all of which the 30 seconds bounds:
// - every operation costing the same factor more at every size (on December 9
//   a start made five times slower that way read 12.3 and passed; made 13 to
//   14 times slower, 33 to 35 seconds on a laptop, it failed on the 30 seconds
//   alone);
// - growth between linear and square (a step that grows as the kept
//   operations to the power 1.5 can read at most 19.9, so it is noticed only
//   when it is nearly the whole start);
// - anything the start waits for and does not compute itself: a child
//   process, a sleep, a lock, slow storage. The ratio's reading is the CPU
//   time of this one process (a start that slept its way to 73 seconds read
//   6.7 and failed on the 30 seconds alone).
// The storage bound and the inventory assertions are exact, as before.
//
// Why the 30 seconds is back. #41 (the empty note history hashed once per
// process) made this start cheaper. Ten hosted readings on trees with #41 are
// 8.0 to 12.8 seconds (runs 47616005465, 47618433332, 47623531895,
// 47774753116 and 48451894219) where December 5 read up to 25.4, so 30
// seconds is 2.4 to 3.8 times a hosted reading and no longer a near miss. It
// is still a number of seconds on a runner nobody chooses. A run that fails
// on it alone has a start that costs more in its operations, or one whose
// cost grows short of a square, or one that waits, or a slow or busy machine.
// The two lines the test prints tell some of these apart. Wall-clock seconds
// well over the CPU seconds are a wait, or a machine with more to run than it
// has cores. A cost on every operation of the contract moves the ratio above
// the usual 7 to 9, toward 15. A cost on the kept operations alone does not
// (a start made twelve times as long that way read 7.3 and 7.4): like a slow
// machine it shows as more CPU seconds in all three starts at an ordinary
// ratio. Where the lines do not say which, the same file run again on another
// runner or a quiet machine does. A busy machine has failed it once: a laptop
// running three full suites at a time (November 19, 2026, when the start
// alone took 6.3 to 8.5 seconds there).
//
// Why 5,000 operations. Against a smaller comparison start the bound would
// have to sit higher: against 2,000 a plain slowdown can read up to 35, and so
// small a start is in good part start-up (hosted, that ratio read 13.4 to
// 16.0).
// A larger one hides the growth: the storage limit keeps 36,734 of the 70,000
// operations, and against 10,000 a squared step that made the large start use
// eighteen times the CPU time moved the ratio only from about 5 to about 14.
const COMPARISON_OPERATIONS = 5_000, MAX_CPU_RATIO = 18, MAX_WALL_SECONDS = 30;

test("AH-2 start bounds 70000 operation context, completes within 30 seconds, and its CPU time stays within a multiple of a 5000 operation start", t => {
  const ended = (run, what) => {
    assert.equal(run.result.error, undefined, `${what} must end before the ${HANG_GUARD_MS / 1000} second hang guard`);
    assert.equal(run.result.status, 0, run.result.stderr);
    assert.ok(run.cpu > 0, `${what} must report the CPU time it used`);
  };
  const before = measuredStart(t, COMPARISON_OPERATIONS);
  ended(before, "the comparison start before the large one");
  const { f, result, seconds, cpu } = measuredStart(t, 70_000);
  // STACKS-1A fresh setup stores the same bounded inventory in its first stack.
  const selected = stackCatalog(f.root).stacks[0];
  const file = selected ? join(selected.folder, CONTEXT_BASENAME) : join(f.root, CONTEXT_FILE);
  const bytes = existsSync(file) ? statSync(file).size : 0;
  t.diagnostic(`70000-operation start: ${seconds.toFixed(3)} seconds; ${cpu.toFixed(3)} seconds of CPU; context ${bytes} bytes; bound ${MAX_CONTEXT_BYTES} bytes; wall-clock bound ${MAX_WALL_SECONDS} seconds; hang guard ${HANG_GUARD_MS / 1000} seconds`);
  ended({ result, cpu }, "the 70000-operation start");
  const after = measuredStart(t, COMPARISON_OPERATIONS);
  ended(after, "the comparison start after the large one");
  // The slower of the two comparison starts: a machine that slowed down while
  // the large start ran is still slow for the one after it.
  const comparison = Math.max(before.cpu, after.cpu), ratio = cpu / comparison;
  t.diagnostic(`${COMPARISON_OPERATIONS}-operation starts before and after: ${before.cpu.toFixed(3)} and ${after.cpu.toFixed(3)} seconds of CPU (${before.seconds.toFixed(3)} and ${after.seconds.toFixed(3)} seconds); CPU ratio ${ratio.toFixed(2)}; bound ${MAX_CPU_RATIO}`);
  assert.ok(bytes <= MAX_CONTEXT_BYTES, `context exceeds storage bound: ${bytes}`);
  const ctx = JSON.parse(readFileSync(file, "utf8"));
  for (const entry of Object.values(ctx.operations)) {
    assert.equal(entry.note_integrity?.v, 1, "capacity planning must include each empty note-history baseline");
    assert.match(entry.note_integrity.digest, /^sha256:[a-f0-9]{64}$/);
  }
  assert.equal(ctx.inventory.contract_operations, 70_000);
  assert.equal(ctx.inventory.retained_operations + ctx.inventory.omitted_operations, 70_000);
  assert.ok(ctx.inventory.omitted_operations > 0);
  assert.match(result.stdout, /70000 operations/);
  assert.match(result.stdout, /omitted.*storage limit/);
  assert.ok(ratio <= MAX_CPU_RATIO, `the 70000-operation start used ${ratio.toFixed(2)} times the CPU time of a ${COMPARISON_OPERATIONS}-operation start (${cpu.toFixed(3)} against ${comparison.toFixed(3)} seconds); bound ${MAX_CPU_RATIO}`);
  // Last, so a start that is over both bounds is reported by its ratio, which
  // says more about the cause; the lines above carry both readings either way.
  assert.ok(seconds <= MAX_WALL_SECONDS, `the 70000-operation start took ${seconds.toFixed(3)} seconds of wall clock (${cpu.toFixed(3)} seconds of its own CPU time, CPU ratio ${ratio.toFixed(2)}); bound ${MAX_WALL_SECONDS} seconds`);
});

test("AH-2 start names an outside symlink contract while the static inventory still counts its operations", t => {
  const f = fixture(t), target = join(f.base, "outside.json");
  writeFileSync(target, contract(2));
  symlinkSync(target, join(f.root, "openapi.json"));
  const result = start(f);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Static API inventory:.*2 operations/);
  assert.match(result.stdout, /CONTRACT_SYMLINK_OUTSIDE_PROJECT.*openapi\.json/);
  assert.doesNotMatch(result.stdout, /no OpenAPI contract found/i);
  assert.equal(existsSync(join(f.root, CONTEXT_FILE)), false);
  const json = start(f, "--json");
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.deepEqual(report.setup.context.omissions, [{ code: "CONTRACT_SYMLINK_OUTSIDE_PROJECT", file: "openapi.json" }]);
  assert.equal(report.inventory.summary.operations, 2);
});

test("AH-2 outside prior contract paths are omitted without claiming a symbolic link", t => {
  const f = fixture(t);
  writeFileSync(join(f.base, "outside.json"), contract(1));
  const plan = planSetupContract(f.root, { name: "local", baseUrlSource: "config",
    file: join(f.root, LAYOUT.environments) }, { env: {}, contextContract: "../outside.json" });
  assert.equal(plan.contract, null);
  assert.deepEqual(plan.report.omissions, [{ code: "CONTRACT_OUTSIDE_PROJECT", file: "outside.json" }]);
});
