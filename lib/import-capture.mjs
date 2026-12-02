// Capture: send one imported request that has no check, on the operator's
// word, keep what the response showed, and offer a check.
//
// A Postman request with no test has nothing to check. After an import that
// named an environment it can be sent as a saved request, and that proves
// nothing afterwards. Capture closes the gap in two steps a person takes:
// observe (one request is sent once, and a check is PROPOSED from the shape of
// what came back) and accept (nothing is sent; the request becomes a suite
// step whose check is labelled `observed`).
//
// The rules, each pinned by a test through the command:
//   - Only a candidate is ever sent: an item the last import saved as a
//     request, whose todo entry is still what that import wrote, and that
//     holds no variable nothing defines. Naming anything else sends nothing.
//   - A proposal says the status and, for a JSON object, which fields were
//     there and of what type. No value of the response and no header is in
//     it. It is the same for the same response.
//   - Nothing reaches a committed file before accept. A pending record is
//     private and holds no response value.
//   - An observed check is never mistaken for a test the team wrote: it keeps
//     its label through an import, an export and a round trip.
//
// Pure functions. The CLI reads the files, asks Git, sends and writes.
import { createHash } from "node:crypto";
import { stableStringify, OBSERVED_TEST_MARKER } from "./import.mjs";
import { contextShape } from "./operation-context.mjs";
import { redactMetadataSecrets } from "./verdicts.mjs";
import { CLI_NAME } from "./brand.mjs";
import { LAYOUT } from "./layout.mjs";

export { OBSERVED_TEST_MARKER };
export const OBSERVED = "observed";
export const CAPTURES_DIRECTORY = "local/captures";
export const PROPOSAL_LEVELS = 3, PROPOSAL_CLAUSES = 25;
export const OBSERVATION_ID = /^obs-[a-f0-9]{12}$/;
const READS = new Set(["GET", "HEAD", "OPTIONS"]);
const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const CLAUSE_TYPES = ["string", "number", "boolean", "object", "array"];
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const label = (text) => String(redactMetadataSecrets(String(text))).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 160);
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The digest an import records for a todo entry, and the one an observation is tied to. */
export const entryDigest = (entry) => sha256(stableStringify(entry));
export const requestKind = (method) => READS.has(String(method ?? "GET").toUpperCase()) ? "read" : "write";
/** Where a pending observation sits, relative to the project. */
export const pendingPath = (stack, observation) => `${LAYOUT.collection}/${stack}/${CAPTURES_DIRECTORY}/${observation}.json`;

/** The names an entry still spells `{{name}}`: variables nothing defined at import. */
export function undefinedVariables(entry) {
  const names = new Set();
  const visit = (value, depth = 0) => {
    if (depth > 64) return;
    if (typeof value === "string") for (const match of value.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/gu)) names.add(match[1]);
    else if (Array.isArray(value)) for (const item of value) visit(item, depth + 1);
    else if (object(value)) for (const [key, child] of Object.entries(value)) { visit(key, depth + 1); visit(child, depth + 1); }
  };
  for (const field of ["path", "params", "headers", "body"]) visit(entry?.[field]);
  return [...names].sort(byName);
}

// --- which entries can be captured -----------------------------------------------

/**
 * Every todo entry as a candidate or as not capturable with its reason, in
 * the collection's order. `manifest` is the import's provenance manifest.
 */
export function captureCandidates({ todo, manifest }) {
  const saved = object(manifest?.saved_requests) ? manifest.saved_requests : {}, unsaved = object(manifest?.unsaved) ? manifest.unsaved : {};
  const digests = object(manifest?.items) ? manifest.items : {};
  const position = new Map((Array.isArray(manifest?.order) ? manifest.order : []).map((id, index) => [id, index]));
  const candidates = [], rest = [];
  const entries = (Array.isArray(todo) ? todo : []).filter((entry) => object(entry) && typeof entry.id === "string")
    .sort((a, b) => (position.get(a.id) ?? Infinity) - (position.get(b.id) ?? Infinity));
  for (const entry of entries) {
    const method = String(entry.method ?? "GET").toUpperCase(), row = { id: entry.id, method, kind: requestKind(method), path: label(entry.path ?? "") };
    const record = saved[entry.id], needs = undefinedVariables(entry);
    if (digests[entry.id] !== entryDigest(entry))
      rest.push({ ...row, code: "IMPORT_CAPTURE_ENTRY_CHANGED", reason: "its todo entry was changed since the import that wrote it" });
    else if (!object(record) || record.planned === false) {
      const codes = Array.isArray(unsaved[entry.id]) ? unsaved[entry.id].filter((code) => typeof code === "string" && /^[A-Z][A-Z0-9_]{2,80}$/.test(code)) : [];
      rest.push({ ...row, code: codes[0] ?? "IMPORT_CAPTURE_NOT_SAVED", ...(codes.length > 1 ? { codes } : {}),
        reason: codes.length ? "the import did not write it as a saved request" : "the last import did not write it as a saved request; import again to see why" });
    } else if (needs.length)
      rest.push({ ...row, code: "IMPORT_CAPTURE_VARIABLE_UNDEFINED", needs: needs.map(label), reason: `it needs a value for ${needs.map(label).join(", ")}, which nothing defines; it can be sent as a saved request once its values file has ${needs.length === 1 ? "it" : "them"}` });
    else candidates.push({ ...row, entry });
  }
  return { candidates, not_capturable: rest };
}

/** The step capture sends: the todo entry without the sentence that says why it is there. */
export function captureStep(entry) {
  const { todo: _reason, ...step } = entry;
  return step;
}

// --- the proposal -------------------------------------------------------------------

const LEFT = Object.freeze({
  key: "its key is empty or holds a dot, so no path names it",
  dropped: "the values-free shape left it out (a blank, overlong or secret-looking key, or more than 50 keys)",
  name: "its key is not a plain name (letters, digits, _ and -, starting with a letter or _, at most 64)",
  cut: "the values-free shape was cut off before it",
  depth: `it lies below the ${PROPOSAL_LEVELS} levels a proposal follows`,
  full: `the proposal holds at most ${PROPOSAL_CLAUSES} clauses`,
  refused: "its clause did not pass the suite's own checks",
});

/**
 * The check a response suggests. `body` is the parsed response as the engine
 * kept it in its private run file, or undefined when there is none.
 * `refusal(clause)` is the suite's own validation and secret scan: a reason
 * or null. Returns `{ expect, left_out: [{ reason, count }] }`; no value of
 * the response is in either.
 */
export function proposeCheck({ status, body, refusal = () => null }) {
  const expect = [{ status }], left = new Map();
  const leave = (reason, count = 1) => { if (count > 0) left.set(reason, (left.get(reason) ?? 0) + count); };
  const offer = (clause) => {
    if (expect.length >= PROPOSAL_CLAUSES) { leave(LEFT.full); return false; }
    if (refusal(clause)) { leave(LEFT.refused); return false; }
    expect.push(clause); return true;
  };
  // A body that is not an object is one value: its type is all there is to say.
  if (Array.isArray(body)) offer({ json: "", type: "array" });
  else if (typeof body === "number" || typeof body === "boolean") offer({ json: "", type: typeof body });
  else if (object(body)) {
    // Breadth first: every top-level field before any nested one, keys in
    // sorted order, so what is kept under the bounds does not depend on the
    // order the server wrote them in.
    let level = [{ shape: contextShape(body).shape, value: body, path: [] }];
    for (let depth = 1; level.length; depth++) {
      const next = [];
      for (const node of level) {
        const properties = object(node.shape?.properties) ? node.shape.properties : {};
        leave(LEFT.dropped, Object.keys(node.value).filter((key) => !Object.hasOwn(properties, key)).length);
        for (const key of Object.keys(properties).sort(byName)) {
          if (!key || key.includes(".")) { leave(LEFT.key); continue; }
          if (!PLAIN_NAME.test(key)) { leave(LEFT.name); continue; }
          const child = properties[key], path = [...node.path, key].join(".");
          const clause = child?.type === "null" ? { json: path, exists: true } : CLAUSE_TYPES.includes(child?.type) ? { json: path, type: child.type } : null;
          if (!clause) { leave(LEFT.cut); continue; }
          if (!offer(clause) || child.type !== "object" || !object(node.value[key])) continue;
          if (depth < PROPOSAL_LEVELS) next.push({ shape: child, value: node.value[key], path: [...node.path, key] });
          else leave(LEFT.depth, Object.keys(node.value[key]).length);
        }
      }
      level = next;
    }
  }
  return { expect, left_out: [...left].map(([reason, count]) => ({ reason, count })) };
}

// --- the pending record ---------------------------------------------------------------

const clauseOk = (clause) => object(clause) && (
  (Object.keys(clause).length === 1 && Number.isInteger(clause.status) && clause.status >= 200 && clause.status <= 299)
  || (Object.keys(clause).length === 2 && typeof clause.json === "string" && clause.json.length <= 512
    && (clause.exists === true || CLAUSE_TYPES.includes(clause.type))));

/** One observation as it is kept until a person accepts or discards it. No response value. */
export function pendingRecord({ observation, suite, item, entry, stack, environment, status, proposal, run, observedAt, context }) {
  return { v: 1, kind: "import-capture-observation", observation, suite, item, entry_sha256: entryDigest(entry), stack, environment,
    method: String(entry.method ?? "GET").toUpperCase(), path: String(entry.path ?? ""), status, expect: proposal.expect, left_out: proposal.left_out,
    run: run ?? null, observed_at: observedAt, context };
}

/** A pending record read back, or null when it is not one. Its clauses can only be the forms a proposal writes. */
export function readPendingRecord(text) {
  let record;
  try { record = JSON.parse(text); } catch { return null; }
  if (!object(record) || record.v !== 1 || record.kind !== "import-capture-observation" || !OBSERVATION_ID.test(record.observation ?? "")) return null;
  for (const field of ["suite", "item", "stack", "environment", "method", "path", "observed_at"]) if (typeof record[field] !== "string" || !record[field]) return null;
  if (!/^[a-f0-9]{64}$/.test(record.entry_sha256 ?? "") || !Number.isInteger(record.status)) return null;
  if (!Array.isArray(record.expect) || !record.expect.length || record.expect.length > PROPOSAL_CLAUSES || !record.expect.every(clauseOk)) return null;
  if (record.expect[0].status !== record.status || record.expect.slice(1).some((clause) => "status" in clause)) return null;
  if (record.run !== null && !/^run-[A-Za-z0-9-]{8,80}$/.test(record.run ?? "")) return null;
  return record;
}

/** The suite step an accepted observation becomes. */
export function observedStep(entry, record) {
  return { ...captureStep(entry), expect: record.expect.map((clause) => ({ ...clause })), assertion_provenance: record.expect.map(() => OBSERVED) };
}
const allObserved = (step) => Array.isArray(step?.expect) && step.expect.length > 0 && Array.isArray(step.assertion_provenance)
  && step.assertion_provenance.length === step.expect.length && step.assertion_provenance.every((value) => value === OBSERVED);

/** `steps` with `step` at its place in the collection's order: before the first step that follows it there. */
export function placeInOrder(steps, step, order) {
  const position = new Map((Array.isArray(order) ? order : []).map((id, index) => [id, index])), at = position.get(step.id);
  const index = at === undefined ? -1 : steps.findIndex((other) => position.has(other.id) && position.get(other.id) > at);
  return index < 0 ? [...steps, step] : [...steps.slice(0, index), step, ...steps.slice(index)];
}

// --- importing again --------------------------------------------------------------------

/**
 * What a new import does about checks that were observed earlier. `out` is
 * the importer's fresh result and is changed in place: an observed step whose
 * source request is still what it was when observed is carried over from the
 * existing suite file. `observed` is the last manifest's record, `suiteSteps`
 * the steps of the suite file on disk.
 *
 * Returns `{ kept, stale, replaced, gone, records }`; `records` is what the
 * new manifest keeps under `observed`.
 */
export function carryObserved(out, { observed, suiteSteps }) {
  const result = { kept: [], stale: [], replaced: [], gone: [], records: {} };
  const previous = object(observed) ? observed : {}, onDisk = new Map((Array.isArray(suiteSteps) ? suiteSteps : []).filter((step) => typeof step?.id === "string").map((step) => [step.id, step]));
  for (const id of Object.keys(previous).sort(byName)) {
    const record = previous[id];
    if (!object(record) || !/^[a-f0-9]{64}$/.test(record.entry_sha256 ?? "")) continue;
    const step = out.suite.requests.find((candidate) => candidate.id === id);
    if (step) {
      // It came back as a step by itself: with the marked test of an export
      // it is the same observed check; with a test of the collection's own,
      // that test is the check now.
      if (allObserved(step)) { result.kept.push(id); result.records[id] = record; } else result.replaced.push(id);
      continue;
    }
    const index = out.todo.findIndex((entry) => entry.id === id);
    if (index < 0) { result.gone.push(id); continue; }
    const entry = out.todo[index], held = onDisk.get(id);
    if (entryDigest(entry) !== record.entry_sha256 || !allObserved(held)) { result.stale.push(id); continue; }
    const carried = { ...captureStep(entry), expect: held.expect, assertion_provenance: held.assertion_provenance };
    out.todo.splice(index, 1);
    out.suite.requests = placeInOrder(out.suite.requests, carried, out.requests?.order);
    if (out.provenance?.items) out.provenance.items[id] = sha256(stableStringify(carried));
    if (Array.isArray(out.provenance?.complete)) out.provenance.complete = out.provenance.complete.filter((other) => other !== id);
    if (out.requests?.unchecked) delete out.requests.unchecked[id];
    const row = out.report?.items?.find((candidate) => candidate.id === id);
    if (row) { row.status = "imported"; row.notes = [...(row.notes ?? []), `check observed by capture on ${label(record.date ?? "an earlier day")}; it is not a test of the collection`]; }
    if (out.report?.counts) {
      out.report.counts.imported += 1; out.report.counts.todo -= 1;
      out.report.counts.assertions_observed = (out.report.counts.assertions_observed ?? 0) + carried.expect.length;
    }
    result.kept.push(id); result.records[id] = record;
  }
  return result;
}
/** What an import says about checks that were observed earlier. Names only. */
export function renderObserved(observed, { cli = CLI_NAME, suite } = {}) {
  const lines = [];
  if (observed.kept.length) lines.push(`  ${observed.kept.length} request(s) keep the check capture observed (labelled observed, not a test of the collection): ${observed.kept.map(label).join(", ")}`);
  for (const id of observed.stale) lines.push(`  ${label(id)}: its check was observed for an earlier form of the request, so it is back in the todo file without it. Observe it again: ${cli} import capture --suite ${suite} ${label(id)}`);
  for (const id of observed.replaced) lines.push(`  ${label(id)}: the collection now has a test for it; that test is its check, and the observed one was replaced.`);
  for (const id of observed.gone) lines.push(`  ${label(id)}: it is no longer in the collection; its observed check went with it.`);
  return lines.length ? ["", "Observed checks:", ...lines].join("\n") : "";
}

/** How many observed checks a suite holds, and on how many steps. */
export function observedCounts(steps) {
  let requests = 0, checks = 0;
  for (const step of Array.isArray(steps) ? steps : []) {
    const count = (Array.isArray(step?.assertion_provenance) ? step.assertion_provenance : []).filter((value) => value === OBSERVED).length;
    if (count) { requests++; checks += count; }
  }
  return { requests, checks };
}

// --- for a person -----------------------------------------------------------------------

const clauseText = (clause) => "status" in clause ? `status is ${clause.status}` : clause.exists ? `${clause.json || "the body"} is present` : `${clause.json || "the body"} is ${/^[aeiou]/.test(clause.type) ? "an" : "a"} ${clause.type}`;
export function renderCapture(report, { cli = CLI_NAME } = {}) {
  const lines = [`capture: import '${report.suite}'${report.stack ? ` on stack '${report.stack}'` : ""}${report.environment ? `, environment '${report.environment}'` : ""}.`];
  for (const sent of report.sent ?? []) {
    lines.push("", `${label(sent.item)}: ${[sent.method, label(sent.path)].filter(Boolean).join(" ")}`);
    if (sent.outcome === "refused") { lines.push(`  not sent: ${sent.code}${sent.reason ? `: ${sent.reason}` : ""}`); continue; }
    if (sent.outcome === "failed") { lines.push(`  sent, and no response came back: ${sent.code}`); continue; }
    lines.push(`  sent once; the response had status ${sent.status}.`);
    if (sent.outcome === "nothing-proposed") { lines.push("  A check is proposed only for a 2xx response, so there is nothing to accept."); continue; }
    lines.push(`  proposed check (${sent.expect.length} clause(s)); it says what the response looked like, never a value from it:`, ...sent.expect.map((clause) => `    ${clauseText(clause)}`));
    for (const left of sent.left_out ?? []) lines.push(`  left out, ${left.count} field(s): ${left.reason}`);
    if (sent.note) lines.push(`  ${sent.note}`);
    lines.push(`  API context: ${sent.context.state === "recorded" ? "the engine recorded this observation for the operation when the request was sent" : `not recorded in the shared file (${sent.context.code ?? "not captured"}); the observation is in the private run file`}.`,
      `  to make it a suite step:  ${sent.accept}`, `  to drop it:               ${sent.discard}`);
  }
  if (report.accepted) lines.push("", `accepted ${report.accepted.observation}: ${label(report.accepted.item)} is now a step of suite '${report.suite}' with ${report.accepted.clauses} observed clause(s); nothing was sent.`,
    `  An observed check says the API still answers as it did on ${report.accepted.date}. It is not a test the collection had.`,
    `  API context: ${report.accepted.context.state === "recorded" ? "recorded by the engine when the request was sent; nothing was recorded twice" : `not recorded in the shared file (${report.accepted.context.code ?? "not captured"})`}.`,
    `  run it: ${cli} suite run ${report.suite}${report.accepted.environment ? ` --env ${report.accepted.environment}` : ""}`);
  if (report.discarded) lines.push("", `discarded ${report.discarded}; nothing else changed.`);
  if (report.listing) {
    const { candidates, not_capturable: rest, pending } = report.listing;
    lines.push("", `${candidates.length} request(s) can be captured${candidates.length ? ":" : "."}`, ...candidates.map((row) => `  ${row.kind.padEnd(5)} ${row.method.padEnd(7)} ${label(row.id)}`));
    if (rest.length) lines.push("", `${rest.length} request(s) of the todo file cannot:`, ...rest.map((row) => `  ${row.kind.padEnd(5)} ${row.method.padEnd(7)} ${label(row.id)}: ${row.reason} (${row.code})`));
    if (pending.length) lines.push("", "waiting for a decision:", ...pending.map((row) => `  ${row.observation}  ${label(row.item)}  status ${row.status}, ${row.clauses} clause(s), observed ${row.observed_at}`),
      `  accept one: ${cli} import capture --suite ${report.suite} --accept <observation>   drop one: --discard <observation>`);
    if (candidates.length) lines.push("", `Nothing was sent. To send one and see the check it suggests: ${cli} import capture --suite ${report.suite} <id>`,
      `Reads together: ${cli} import capture --suite ${report.suite} --reads. A write is sent only by its id, one per command.`);
    else lines.push("", "Nothing was sent.");
  }
  return lines.join("\n");
}
