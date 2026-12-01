// Stack facts are a projection of the existing note history, not a second
// history or verification system. Applicability is author-supplied metadata.
import { inspectNoteHistory } from './note-history.mjs';
import { validNoteOperations } from './note-key.mjs';
import { redactMetadataSecrets } from './verdicts.mjs';
import { CLI_NAME } from './brand.mjs';
import { decorateNoteRecord, NOTE_DATA_MEANING } from './note-projection.mjs';
import { reviewedNoteDelivery } from './mcp-delivery.mjs';

const own = (value, key) => value !== null && typeof value === 'object' && Object.hasOwn(value, key);

// The facts a request for this operation delivers. Shared with the notes hold
// so the hold and known can never disagree about which facts apply.
// An unresolved operation (null) receives only unrestricted facts.
export function applicableStackFacts(history, operation) {
  return history.active.filter(record => {
    if (typeof record.text !== 'string') return false;
    // An invalid scope must never widen to every operation. History still
    // retains it for show/doctor; request delivery withholds the unsafe fact.
    if (!own(record.provenance, 'operations')) return true;
    const operations = record.provenance.operations;
    return validNoteOperations(operations)
      && (operation === undefined || operations.includes(operation));
  });
}
// Every applicable fact is delivered: there is no count limit on a request.
// A fact is bounded when it is written (8,192 characters), not when it is read,
// and facts sit outside the response budget measure (decision 0037). The notes
// hold digests the same applicableStackFacts list, so what a held write shows
// and what its digest covers cannot differ.
export function stackFactsProjection(ctx, { operation, stack, rankRecords } = {}) {
  // Located as the writer locates stack facts, so each record carries its note's name.
  const history = inspectNoteHistory(ctx?.stack_facts, 'stack', stack ? { stack } : undefined);
  // Once saved applicability was edited, its old extent cannot be recovered
  // from the current file alone. Do not reinterpret a missing operations list
  // as new permission to deliver the claim on every request. Raw history stays
  // available through show; review re-establishes a deliberate baseline.
  if (['invalid', 'changed'].includes(history.state)) return { history, records: [], notes: [],
    receipt: { total: history.active.length, shown: 0, omitted: history.active.length,
      ...(stack ? { show_command: `${CLI_NAME} show --stack ${stack}` } : {}),
      history_state: history.state, reason: 'note-history-review-required' } };
  const applicable = applicableStackFacts(history, operation);
  // Ranking cannot widen applicability: the optional presenter sees only
  // already-eligible records, and its output is intersected with that set.
  const allowed = new Set(applicable.map(record => record.id));
  const decorated = applicable.map(record => decorateNoteRecord(record, { entry: ctx?.stack_facts, history }));
  const ranked = rankRecords ? rankRecords(decorated).filter(record => allowed.has(record.id)) : decorated;
  const records = ranked;
  return { history, records, notes: records.map(record => redactMetadataSecrets(record.text)),
    receipt: { total: applicable.length, shown: records.length, omitted: applicable.length - records.length,
      ...(stack ? { show_command: `${CLI_NAME} show --stack ${stack}` } : {}),
      ...(history.state === 'unbaselined' ? { history_state: history.state, reason: 'note-history-baseline-missing' } : {}) } };
}

export function prependStackFacts(known, ctx, { stack, operation, rankRecords } = {}) {
  if (!stack) return known;
  // Context queries expose complete facts for explicit retrieval. Request
  // envelopes get this projection, never a second copy of the same facts.
  const { stack_facts: queriedFacts, ...withoutStackFacts } = known ?? {};
  const projection = stackFactsProjection(ctx, { stack, operation, rankRecords });
  if (!projection.receipt.total && !projection.receipt.history_state) return queriedFacts ? withoutStackFacts : known;
  const { notes = [], ...operationContext } = withoutStackFacts;
  return { stack_facts: projection.receipt,
    notes: [...projection.notes, ...notes], ...operationContext,
    ...(rankRecords ? { note_projection: { meaning: NOTE_DATA_MEANING, records: [
      ...projection.records.map(record => reviewedNoteDelivery(record, 'stack')),
      ...(known?.note_projection?.records ?? []),
    ] } } : {}) };
}
