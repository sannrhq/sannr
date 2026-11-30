// What an import left for a person or an agent to convert by hand.
//
// The importer never runs a collection's scripts and translates only the
// statements it can state exactly. This module turns what it set aside into a
// worklist: each quarantined script with the request it belongs to, the reason
// it was left, and where it sits in the source document. It carries positions
// and digests, never the script text, so a literal inside a script cannot
// reach the listing. The reader opens the source at the pointer.
//
// Pure functions; the CLI does the I/O.

import { OPERATORS } from "./assertions.mjs";
import { CLI_NAME } from "./brand.mjs";

/** What a suite step can say. Kept beside the engine's operator table so the
 * listing cannot name an operator the runner does not have. */
const OPERATOR_MEANING = {
  equals: "deep, strict equality with the given value",
  not_equals: "the negation of equals",
  exists: "true: the selected value is present, a JSON null included; false: it is absent",
  in: "the selected value is one of the listed values",
  matches: "a string matches a bounded regular expression",
  type: "string, number, boolean, object, array or null",
  gt: "a number greater than the given number",
  lt: "a number less than the given number",
  length: "an array or string of exactly the given length",
};
export const SUITE_CONSTRUCTS = Object.freeze({
  selectors: {
    status: 'the response status; {"status": 200} is equality, {"status": true, "gt": 199} applies an operator',
    header: "a response header, looked up by name without regard to case",
    json: 'a dotted path into the JSON body; a numeric segment indexes an array (data.0.id); "" is the whole body',
  },
  operators: Object.fromEntries(Object.keys(OPERATORS).map((name) => [name, OPERATOR_MEANING[name] ?? "see docs/imports.md"])),
  clause: "one selector and one or more operators; several operators in one clause must all hold",
  step: {
    expect: "a list of clauses; a step with none cannot be saved in a suite",
    capture: 'a map of name to JSON path, bound from a 2xx response: {"capture": {"thingId": "id"}}',
    placeholder: "{name} in a later step's path, query values, headers, JSON body or expected values takes a captured value or a configured variable",
    wait_for: "poll a GET or HEAD until a JSON path equals a value, is one of several, or exists",
  },
});

/** What no suite step can say. These belong in the repository's own tests. */
export const NOT_EXPRESSIBLE = Object.freeze([
  "a check on every element of an array of unknown length (forEach, for, every)",
  "a condition around an assertion (if, switch, try)",
  "an inclusive comparison (at least, at most, within); gt and lt are strict",
  "arithmetic, string building or any other computed expected value",
  "response time or response size",
  "the raw text of a body that is not JSON",
  "JSON Schema validation",
  "a value computed before the request is sent (timestamp, signature, random data)",
  "choosing the next request while the run is under way",
  "a request sent from inside a script",
]);

const GUIDANCE = Object.freeze({
  assertion: "A check the importer recognized and could not state exactly. Write the clause by hand only if one clause says the same thing; otherwise keep the check in the repository's own tests.",
  control: "A loop or a condition. A check on one known element can use an indexed path such as data.0.id; a check on every element, or one that depends on a condition, belongs in the repository's own tests.",
  variable: "A variable set by a script. If the value is one response field, add capture to the step that stores it and use {name} in the later steps; a computed value has no suite form.",
  setup: "A script that runs before the request. It was not executed. A fixed input can be written into the step or set as a configured variable; a value computed for each run has no suite form.",
  flow: "Run order chosen by a script. Suite steps run in file order: reorder them, and keep branching in code.",
  other: "Not recognized as an assertion. Read it: logging and display code can be dropped; anything that checks the response needs a clause or a test of its own.",
});

/**
 * Build the listing from an import result.
 *   source: { path, pointerPrefix, saved } — the path as the caller gave it,
 *   a prefix for documents that wrap the collection, and how the source
 *   compares with the import saved for this suite ("matches", "differs",
 *   "none").
 */
export function conversionPacket(out, { path, pointerPrefix = "", saved = "none" } = {}) {
  const conversions = (out.conversions ?? []).map((entry) => ({
    item: entry.item,
    step: entry.step ?? null,
    scope: entry.scope,
    ...(entry.folder ? { folder: entry.folder } : {}),
    event: entry.event,
    test: entry.test,
    kind: Object.hasOwn(GUIDANCE, entry.kind) ? entry.kind : "other",
    reason: entry.reason,
    source: { pointer: entry.pointer === null ? null : `${pointerPrefix}${entry.pointer}`, lines: entry.lines, sha256: entry.sha256 },
  }));
  const by_kind = {};
  for (const entry of conversions) by_kind[entry.kind] = (by_kind[entry.kind] ?? 0) + 1;
  return {
    v: 1,
    suite: out.name,
    source: { path, kind: out.report.source_kind, sha256: out.provenance.source_sha256, saved_import: saved },
    counts: { scripts: conversions.length, requests: new Set(conversions.map((entry) => entry.item).filter((item) => item !== null)).size,
      inherited: conversions.filter((entry) => entry.item === null).length, by_kind },
    conversions,
    guidance: Object.fromEntries(Object.keys(by_kind).sort().map((kind) => [kind, GUIDANCE[kind]])),
    constructs: SUITE_CONSTRUCTS,
    not_expressible: NOT_EXPRESSIBLE,
  };
}

/** The same listing for a person. */
export function renderConversionPacket(packet, { cli = CLI_NAME } = {}) {
  const saved = { matches: "this is the source of the saved import", differs: `the source has changed since the saved import; run \`${cli} import\` again before converting`,
    none: `no import is saved for this suite yet; run \`${cli} import\` to write it` }[packet.source.saved_import] ?? packet.source.saved_import;
  const lines = [
    `# conversions left — ${packet.suite}`,
    "",
    `Source: ${packet.source.path} (${packet.source.kind}); ${saved}.`,
    `${packet.counts.scripts} quarantined script(s): ${packet.counts.scripts - packet.counts.inherited} in ${packet.counts.requests} request(s), ${packet.counts.inherited} on a folder or the collection.`,
    "Scripts were not executed and are not copied here. Open the source at each pointer; lines count from 1 inside that script.",
  ];
  let heading = null;
  for (const entry of packet.conversions) {
    const owner = entry.item !== null ? `${entry.item}  [${entry.step}]` : entry.scope === "collection" ? "collection script" : `folder script — ${entry.folder}`;
    if (owner !== heading) { lines.push("", owner); heading = owner; }
    const [first, last] = entry.source.lines;
    lines.push(`  ${entry.event}${entry.test ? ` "${entry.test}"` : ""} — ${first === last ? `line ${first}` : `lines ${first}–${last}`} of ${entry.source.pointer ?? "(no pointer)"}`,
      `    ${entry.kind}: ${entry.reason}`);
  }
  if (packet.conversions.length) {
    lines.push("", "How to convert, by kind");
    for (const [kind, text] of Object.entries(packet.guidance)) lines.push(`  ${kind}: ${text}`);
  }
  lines.push("", "What a suite step can say",
    ...Object.entries(packet.constructs.selectors).map(([name, text]) => `  ${name}: ${text}`),
    `  operators: ${Object.keys(packet.constructs.operators).join(", ")} (${packet.constructs.clause})`,
    ...Object.entries(packet.constructs.step).filter(([name]) => name !== "expect").map(([name, text]) => `  ${name}: ${text}`),
    "", "What it cannot say; keep these in the repository's own tests",
    ...packet.not_expressible.map((text) => `  - ${text}`));
  return lines.join("\n");
}
