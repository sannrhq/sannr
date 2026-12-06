// Inputs for inspectNoteHistory and the shape their outcomes are compared in.
// test/fixtures/note-history-corpus.json holds the outcome each one had before
// the empty history's two digests were computed once per process; the function
// must keep returning exactly these. Every case builds its input afresh: some
// hold accessors, a Proxy or a list that record how the entry was read, and
// that record is part of the outcome.
import { createHash } from 'node:crypto';

// The digests are worked out here on their own, from the published v1 form,
// so a baselined case does not lean on the function under test.
const sorted = value => Array.isArray(value) ? value.map(sorted)
  : value !== null && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(sorted(value))).digest('hex')}`;
const noteId = (text, provenance = null) => sha({ v: 1, text, provenance });
const nulls = entry => (entry.notes ?? []).map(() => null);
const historyDigest = entry => sha({ v: 1, notes: entry.notes ?? [], notes_provenance: entry.notes_provenance ?? nulls(entry),
  notes_superseded: entry.notes_superseded ?? nulls(entry), note_replacements: entry.note_replacements ?? [] });
const reviewDigest = entry => sha({ v: 1, note_reviews: entry.note_reviews ?? [], note_retirements: entry.note_retirements ?? [] });
const baselined = (entry, fields = {}) => ({ ...entry,
  note_integrity: { v: 1, digest: historyDigest(entry), prior_integrity: 'recorded', acknowledgements: [], ...fields } });
const reviewBaselined = entry => ({ ...entry, note_review_integrity: { v: 1, digest: reviewDigest(entry) } });

const OP = 'GET /items', OTHER = `sha256:${'a'.repeat(64)}`;
const stamp = { by: 'fixture-author', at: '2026-09-30' }, later = { by: 'fixture-author', at: '2026-10-02' };
const first = 'The list is paged by cursor.', second = 'The list is paged by cursor; the cursor expires after ten minutes.';
const FIELDS = ['notes', 'notes_provenance', 'notes_superseded', 'note_replacements', 'note_reviews', 'note_retirements'];
const inventory = () => ({ source_file: null, verified_at: null, contract_digest: null, shape_hash: null, status_codes: [], effect: 'read', fields: {} });
const authored = () => ({ notes: [first], notes_provenance: [{ ...stamp }], notes_superseded: [null] });
const corrected = () => ({ notes: [first, second], notes_provenance: [{ ...stamp }, { ...later }], notes_superseded: [null, null],
  note_replacements: [{ supersedes: noteId(first, stamp), replacement: noteId(second, later), ...later }] });
const review = note_id => ({ note_id, decision: 'trusted', by: 'Reviewer', actor: 'person', at: '2026-10-03T00:00:00Z', evidence: [] });
const retirement = replacement => ({ replacement, actor: 'person', reason: 'removed' });
const reference = () => ({ run_id: 'run-fixture-1', state: 'unavailable', digest: null,
  provenance: { initiator: 'unknown', transport: 'unknown', observed_at: null, package_version: null, build_id: null },
  scope: { operation: null, protocol: null, environment: null, provider: null, contract_digest: null } });
const nested = depth => { let value = 'leaf'; for (let i = 0; i < depth; i++) value = { inner: value }; return value; };

// An object whose named fields are accessors; each read is recorded, and a
// field given a list answers its successive reads from that list in turn.
function reading(fields, base = {}) {
  const reads = [], entry = { ...base };
  for (const [key, answer] of Object.entries(fields)) {
    let count = 0;
    Object.defineProperty(entry, key, { enumerable: true, get() {
      reads.push(key);
      const value = Array.isArray(answer?.inTurn) ? answer.inTurn[Math.min(count, answer.inTurn.length - 1)] : answer;
      count += 1;
      if (value instanceof Error) throw value;
      return value;
    } });
  }
  return { entry, reads };
}
// A Proxy that records every operation the function performs on its target.
function watched(target) {
  const reads = [], name = key => typeof key === 'symbol' ? key.toString() : key;
  const entry = new Proxy(target, {
    get(object, key, receiver) { reads.push(`get ${name(key)}`); return Reflect.get(object, key, receiver); },
    has(object, key) { reads.push(`has ${name(key)}`); return Reflect.has(object, key); },
    ownKeys(object) { reads.push('ownKeys'); return Reflect.ownKeys(object); },
    getPrototypeOf(object) { reads.push('getPrototypeOf'); return Reflect.getPrototypeOf(object); },
    getOwnPropertyDescriptor(object, key) { reads.push(`getOwnPropertyDescriptor ${name(key)}`); return Reflect.getOwnPropertyDescriptor(object, key); },
  });
  return { entry, reads };
}

/** Every case: a name and `make`, which returns `{ args, reads? }` for one call. */
export function noteHistoryCorpus() {
  const cases = [];
  const add = (name, make) => cases.push({ name, make: () => { const made = make(); return Array.isArray(made) ? { args: made } : made; } });

  // No history field at all.
  add('no argument', () => []);
  add('no entry, an operation', () => [undefined, OP]);
  add('an empty object', () => [{}]);
  add('an empty object, an operation and a stack', () => [{}, OP, { stack: 'fixture' }]);
  add('a frozen empty object', () => [Object.freeze({}), OP]);
  add('an inventory entry, no baseline', () => [inventory(), OP]);
  add('an inventory entry, baselined', () => [baselined(inventory()), OP]);
  add('an inventory entry, its baseline set to undefined', () => [{ ...baselined(inventory()), note_integrity: undefined }, OP]);
  add('no history, the baseline of another history', () => [{ note_integrity: { v: 1, digest: OTHER, prior_integrity: 'recorded', acknowledgements: [] } }, OP]);
  add('no history, a malformed baseline', () => [{ note_integrity: { v: 2 } }, OP]);
  add('no history, a baseline with an acknowledgement', () => [baselined({}, { prior_integrity: 'unknown', acknowledgements: [
    { ...stamp, reason: 'baseline_mismatch', previous_digest: OTHER, accepted_digest: historyDigest({}) }] }), OP]);
  add('no history, a review baseline', () => [reviewBaselined(baselined({})), OP]);
  add('no history, the review baseline of other reviews', () => [{ ...baselined({}), note_review_integrity: { v: 1, digest: OTHER } }, OP]);
  add('no history, a malformed review baseline', () => [{ note_review_integrity: { v: 1, digest: OTHER, extra: true } }, OP]);
  add('no history, identifiers that are not a list', () => [{ note_identifiers: 'none' }, OP]);
  add('no history, an identifier for a note that is not there', () => [{ note_identifiers: [
    { identifier: '0f0e0d0c-0b0a-8908-8706-050403020100', first: noteId('gone') }] }, OP]);
  for (const field of FIELDS) add(`${field} set to undefined`, () => [{ [field]: undefined }, OP]);
  add('all six fields set to undefined', () => [Object.fromEntries(FIELDS.map(field => [field, undefined])), OP]);

  // Not a plain object.
  add('null', () => [null, OP]);
  add('a string', () => ['notes', OP]);
  add('a number', () => [42]);
  add('a list', () => [[], OP]);
  add('a list with a notes property', () => [Object.assign([], { notes: [first] }), OP]);
  add('a Map', () => [new Map([['notes', [first]]]), OP]);
  add('a function', () => [() => {}, OP]);
  add('an object with no prototype', () => [Object.create(null), OP]);
  add('an object with no prototype and a note', () => [Object.assign(Object.create(null), { notes: [first] }), OP]);
  add('an object that inherits a note', () => [Object.create({ notes: [first] }), OP]);
  add('a class instance with a note', () => [new (class Entry { notes = [first]; })(), OP]);

  // Each field present.
  for (const field of FIELDS) add(`${field} present and empty`, () => [{ [field]: [] }, OP]);
  add('all six fields present and empty', () => [Object.fromEntries(FIELDS.map(field => [field, []])), OP]);
  add('all six fields present and empty, baselined', () => [reviewBaselined(baselined(Object.fromEntries(FIELDS.map(field => [field, []])))), OP]);
  for (const field of FIELDS) for (const [label, value] of [['null', null], ['an object', {}], ['text', 'text'], ['zero', 0]])
    add(`${field} set to ${label}`, () => [{ [field]: structuredClone(value) }, OP]);

  // Notes.
  add('one note, nothing else', () => [{ notes: [first] }, OP]);
  add('one note, no operation', () => [{ notes: [first] }]);
  add('one authored note, baselined', () => [baselined(authored()), OP, { stack: 'fixture' }]);
  add('one authored note, the baseline of another history', () => [{ ...authored(), note_integrity: { ...baselined({}).note_integrity } }, OP]);
  add('one authored note, no baseline', () => [authored(), OP]);
  add('two notes, one provenance row', () => [{ notes: [first, second], notes_provenance: [{ ...stamp }] }, OP]);
  add('notes that are not text', () => [{ notes: [7, '   ', ''] }, OP]);
  add('the same note twice', () => [{ notes: [first, first] }, OP]);
  add('provenance without an author', () => [{ notes: [first], notes_provenance: [{ at: stamp.at }] }, OP]);
  add('provenance that is a list', () => [{ notes: [first], notes_provenance: [[]] }, OP]);
  add('a note with an evidence reference', () => [baselined({ notes: [first], notes_provenance: [{ ...stamp, evidence: [reference()] }], notes_superseded: [null] }), OP]);
  add('a note with a malformed evidence reference', () => [{ notes: [first], notes_provenance: [{ ...stamp, evidence: [{ run_id: 'not a run' }] }] }, OP]);
  add('a machine note superseded by a marker', () => [baselined({ notes: ['GET /items was unreachable.'],
    notes_provenance: [{ kind: 'learn_reachability_failure', by: 'learn', at: stamp.at }],
    notes_superseded: [{ reason: 'successful_verification', at: later.at }] }), OP]);
  add('a marker that is not valid', () => [{ notes: [first], notes_superseded: [{ reason: 'because' }] }, OP]);
  add('a correction, baselined', () => [baselined(corrected()), OP, { stack: 'fixture' }]);
  add('a correction with a stored identifier', () => [{ ...baselined(corrected()),
    note_identifiers: [{ identifier: '0f0e0d0c-0b0a-8908-8706-050403020100', first: noteId(first, stamp) }] }, OP]);
  add('a correction, its baseline of another history', () => [{ ...corrected(), note_integrity: { ...baselined({}).note_integrity } }, OP]);
  add('a replacement that names a missing note', () => [{ ...authored(), note_replacements: [{ supersedes: noteId(first, stamp), replacement: OTHER, ...later }] }, OP]);
  add('a malformed replacement', () => [{ ...authored(), note_replacements: [{ supersedes: 'first' }] }, OP]);
  add('replacements in a cycle', () => [{ notes: [first, second], notes_provenance: [{ ...stamp }, { ...later }], note_replacements: [
    { supersedes: noteId(first, stamp), replacement: noteId(second, later), ...later },
    { supersedes: noteId(second, later), replacement: noteId(first, stamp), ...later }] }, OP]);
  add('a reviewed note, both baselines', () => [reviewBaselined(baselined({ ...authored(), note_reviews: [review(noteId(first, stamp))] })), OP]);
  add('a reviewed note, no review baseline', () => [baselined({ ...authored(), note_reviews: [review(noteId(first, stamp))] }), OP]);
  add('a review and no notes', () => [{ note_reviews: [review(noteId('gone'))] }, OP]);
  add('a malformed review and no notes', () => [{ note_reviews: [{ note_id: 'gone' }] }, OP]);
  add('a retired correction, both baselines', () => [reviewBaselined(baselined({ ...corrected(), note_retirements: [retirement(noteId(second, later))] })), OP]);
  add('a retirement and no notes', () => [{ note_retirements: [retirement(noteId('gone'))] }, OP]);
  add('two retirements of one correction', () => [{ ...corrected(), note_retirements: [retirement(noteId(second, later)), retirement(noteId(second, later))] }, OP]);

  // History that is not plain JSON.
  add('a note that is not a number', () => [{ notes: [NaN] }, OP]);
  add('a note that is undefined', () => [{ notes: [undefined] }, OP]);
  add('a note that is a symbol', () => [{ notes: [Symbol('note')] }, OP]);
  add('a notes list with a hole', () => { const notes = [first, second]; notes[3] = second; return [{ notes }, OP]; });
  add('a notes list that holds itself', () => { const notes = [first]; notes.push(notes); return [{ notes }, OP]; });
  add('provenance nested 64 deep', () => [{ notes: [first], notes_provenance: [nested(62)] }, OP]);
  add('provenance nested past the depth limit', () => [{ notes: [first], notes_provenance: [nested(70)] }, OP]);
  add('provenance that is a Date', () => [{ notes: [first], notes_provenance: [new Date(0)] }, OP]);
  add('provenance with an accessor', () => [{ notes: [first], notes_provenance: [{ by: stamp.by, get at() { return stamp.at; } }] }, OP]);
  add('provenance with its own toJSON', () => [{ notes: [first], notes_provenance: [{ ...stamp, toJSON() { return null; } }] }, OP]);
  add('a notes list with its own toJSON', () => [{ notes: Object.assign([first], { toJSON() { return []; } }) }, OP]);
  add('an entry with its own toJSON and no history', () => [{ toJSON() { return { notes: [first] }; } }, OP]);
  add('an entry with its own toJSON and a note', () => [{ notes: [first], toJSON() { return {}; } }, OP]);
  add('reviews that hold a BigInt', () => [{ note_reviews: [1n] }, OP]);
  add('retirements with an accessor', () => [{ note_retirements: [{ get replacement() { return OTHER; } }] }, OP]);
  add('a note and reviews that are not JSON', () => [{ notes: [first], note_reviews: [() => {}] }, OP]);

  // Accessors on the entry: how often and in what order each field is read.
  const call = ({ entry, reads }, ...rest) => ({ args: [entry, ...rest], reads });
  add('accessor: notes reads as undefined', () => call(reading({ notes: undefined }), OP));
  add('accessor: all six fields read as undefined', () => call(reading(Object.fromEntries(FIELDS.map(field => [field, undefined]))), OP));
  add('accessor: every field the function reads, all undefined', () => call(reading(Object.fromEntries(
    [...FIELDS, 'note_integrity', 'note_review_integrity', 'note_identifiers'].map(field => [field, undefined]))), OP));
  add('accessor: notes reads as an empty list', () => call(reading({ notes: [] }), OP));
  add('accessor: notes reads as a note', () => call(reading({ notes: [first] }), OP));
  add('accessor: all six fields read as empty lists', () => call(reading(Object.fromEntries(FIELDS.map(field => [field, []]))), OP));
  add('accessor: notes is undefined once, then a note', () => call(reading({ notes: { inTurn: [undefined, [first]] } }), OP));
  add('accessor: notes is one note, then another', () => call(reading({ notes: { inTurn: [[first], [second]] } }), OP));
  add('accessor: provenance is undefined once, then text', () => call(reading({ notes_provenance: { inTurn: [undefined, 'text'] } }), OP));
  add('accessor: superseded is a list, then undefined', () => call(reading({ notes_superseded: { inTurn: [[], undefined] } }), OP));
  add('accessor: reviews are undefined once, then a review', () => call(reading({ note_reviews: { inTurn: [undefined, [review(OTHER)]] } }), OP));
  add('accessor: notes throws', () => call(reading({ notes: new Error('notes') }), OP));
  add('accessor: provenance throws', () => call(reading({ notes_provenance: new Error('provenance') }), OP));
  add('accessor: replacements throw', () => call(reading({ note_replacements: new Error('replacements') }), OP));
  add('accessor: reviews throw', () => call(reading({ note_reviews: new Error('reviews') }), OP));
  add('accessor: the baseline throws', () => call(reading({ note_integrity: new Error('baseline') }), OP));
  add('accessor: an inventory entry whose baseline is read', () => call(reading({ note_integrity: baselined({}).note_integrity }, inventory()), OP));
  add('proxy: an empty object', () => call(watched({}), OP));
  add('proxy: an inventory entry, baselined', () => call(watched(baselined(inventory())), OP));
  add('proxy: one authored note, baselined', () => call(watched(baselined(authored())), OP));
  add('proxy: a reviewed note and no review baseline', () => call(watched({ ...authored(), note_reviews: [review(noteId(first, stamp))] }), OP));
  add('proxy: a list', () => call(watched([]), OP));
  add('a watched empty notes list', () => { const notes = watched([]); return { args: [{ notes: notes.entry }, OP], reads: notes.reads }; });
  add('a notes list whose map answers for itself', () => {
    const reads = [], notes = new (class Notes extends Array { map() { reads.push('map'); return [{ ...stamp }]; } })();
    notes.push(first);
    return { args: [{ notes }, OP], reads };
  });
  return cases;
}

/** What one call did, as plain JSON: the result, or what it threw, and the
 * reads the input recorded. The issues are kept without their wording, and
 * the active and superseded records by their place in `records`, whose own
 * objects they are. */
export function noteHistoryOutcome(inspect, { args, reads }) {
  let outcome;
  try {
    const result = inspect(...args), place = record => result.records.indexOf(record);
    outcome = { ...result, active: result.active.map(place), history: result.history.map(place),
      issues: result.issues.map(({ message, ...issue }) => issue) };
  } catch (error) { outcome = { threw: error instanceof Error ? error.message : String(error) }; }
  return JSON.parse(JSON.stringify({ ...outcome, ...(reads ? { reads: [...reads] } : {}) },
    (key, value) => typeof value === 'bigint' || typeof value === 'symbol' || typeof value === 'function' ? String(value) : value));
}
