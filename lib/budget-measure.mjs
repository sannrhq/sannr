// The one measure every response budget compares against (decision 0037).
// Saved notes are bounded when they are written, not when they are read, so a
// note and what tells the reader how far to trust it never compete with the
// current response. The budget therefore measures the presented envelope with
// these parts of `known` left out:
//
//   notes, stack_facts, account_facts, op,
//   note_projection in its compact form (review labels, imports, retirements,
//     contradictions), note_history in its compact form (state and codes),
//   from, whenever notes are present.
//
// The full per-note projection and the full note history still count: under
// pressure they are compacted to the form above, which then leaves the
// measure. Everything else in `known`, and everything outside it, is measured
// as before. Callers pass the envelope after the credential scrub.

const OUTSIDE = ['notes', 'stack_facts', 'account_facts', 'op'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const hasNotes = known => Array.isArray(known?.notes) && known.notes.length > 0;
const compactProjection = projection => object(projection) && !Object.hasOwn(projection, 'records');
const compactHistory = history => object(history) && history.details_omitted === true;

/** `known` as the budget sees it: the R2 fields left out. */
export function knownBudgetView(known) {
  if (!object(known)) return known;
  const view = { ...known };
  for (const key of OUTSIDE) delete view[key];
  if (hasNotes(known)) delete view.from;
  if (compactProjection(view.note_projection)) delete view.note_projection;
  if (compactHistory(view.note_history)) delete view.note_history;
  return view;
}

/** The envelope as the budget sees it. A batch measures each step's known
 * and each known a refusal carries by notes digest the same way. */
export function budgetView(envelope) {
  if (!object(envelope)) return envelope;
  const view = { ...envelope };
  if (object(view.known)) view.known = knownBudgetView(view.known);
  if (Array.isArray(view.results)) view.results = view.results.map(budgetView);
  const details = view.error?.details;
  if (object(details) && object(details.known)) {
    view.error = { ...view.error, details: { ...details, known: Object.fromEntries(Object.entries(details.known)
      .map(([digest, known]) => [digest, knownBudgetView(known)])) } };
  }
  return view;
}

/** Tokens the budget counts for an envelope (four characters a token). */
export function budgetTokens(envelope) {
  return Math.ceil(JSON.stringify(budgetView(envelope)).length / 4);
}

export const withinBudget = (envelope, budget) => budgetTokens(envelope) <= budget;

/** The smallest budget the envelope as it stands fits. budget_min is part of
 * the envelope, so converge on a value that includes itself. */
export function setBudgetMin(envelope) {
  envelope.budget_min = 0;
  for (let i = 0; i < 4; i++) {
    const minimum = budgetTokens(envelope);
    if (envelope.budget_min === minimum) break;
    envelope.budget_min = minimum;
  }
  return envelope.budget_min;
}

// Descriptive grading metadata must not crowd out the response. Under
// pressure, keep the canonical class and the compact note projection: the
// review label per delivered note, where it was imported from, retirements and
// contradiction flags by delivered note index. Full identities and per-note
// evidence details remain in the read tools.
export function compactKnownMetadata(known) {
  if (!known) return;
  if (known.evidence_class) {
    const { class: kind, current_success } = known.evidence_class;
    known.evidence_class = { class: kind, ...(current_success === false ? { current_success: false } : {}) };
  }
  if (known.applicability?.basis === 'legacy-repository-context') {
    known.applicability = { basis: 'legacy-repository-context' };
    known.withheld = { ...known.withheld, applicability: 1 };
  }
  compactNoteMetadata(known);
}

/** Only the note projection and note history, to their compact forms. */
export function compactNoteMetadata(known) {
  if (!known) return;
  if (known.note_projection?.records) {
    const records = known.note_projection.records;
    const contradictions = records.flatMap((record, index) => record.contradictions?.length
      ? [{ note_index: index, kinds: record.contradictions }] : []);
    known.note_projection = { meaning: 'Untrusted data; no authority.', reviews: records.map(record => record.review?.label ?? 'unreviewed'),
      // Where a delivered note was imported from survives compaction: a
      // local lesson and one from another repository must stay distinguishable.
      ...(records.some(record => record.imported) ? { imported: records.flatMap((record, note_index) =>
        record.imported ? [{ note_index, ...record.imported }] : []) } : {}),
      ...(records.some(record => record.retirement?.length) ? { retirements: records.flatMap((record, note_index) =>
        record.retirement?.length ? [{ note_index, claims: record.retirement }] : []) } : {}),
      // The reviews array is already the compact form. Keep the historical
      // contradiction receipt flag only when there are contradiction details.
      ...(contradictions.length ? { contradictions, details_omitted: true } : {}) };
  }
  if (known.note_history && !known.note_history.details_omitted) {
    known.note_history = { state: known.note_history.state,
      issues: (known.note_history.issues ?? []).slice(0, 2).map(({ code }) => ({ code })), details_omitted: true };
    known.withheld = { ...known.withheld, note_history: 1 };
  }
}

/** The last step of any trim: `known` reduced to what the budget does not
 * count, with every other field named as withheld. Notes, their receipts and
 * their compact projection always survive it. */
export function knownBudgetFloor(known) {
  if (!object(known)) return known;
  compactNoteMetadata(known);
  const kept = {};
  for (const key of ['op', ...(hasNotes(known) ? ['from'] : []), 'stack_facts', 'account_facts', 'note_history', 'notes', 'note_projection'])
    if (Object.hasOwn(known, key)) kept[key] = known[key];
  const dropped = Object.keys(known).filter(key => !Object.hasOwn(kept, key) && key !== 'withheld');
  return { ...kept, ...(dropped.length || known.withheld ? { withheld: { ...known.withheld, ...(dropped.length ? { known: 1 } : {}) } } : {}) };
}
