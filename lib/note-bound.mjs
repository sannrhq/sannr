// Notes are bounded when they are written, so a request can deliver every
// saved note whole at any response budget (decision 0037). The limit is the
// one the managed pointer block already uses.
import { BLOCK_TEXT_MAX } from './block-text.mjs';
import { CLI_NAME } from './brand.mjs';
import { cutOutsideMasks } from './response-redaction.mjs';

export const NOTE_TEXT_MAX = BLOCK_TEXT_MAX;

export const noteTooLong = text => typeof text === 'string' && text.length > NOTE_TEXT_MAX;

export function noteTooLongError(length) {
  return Object.assign(new Error(`A note is limited to ${NOTE_TEXT_MAX} characters; this one has ${length}. Nothing was saved.`),
    { code: 'NOTE_TOO_LONG', limit: NOTE_TEXT_MAX, length });
}

// Notes that learn generates hold text from the configuration (the base URL)
// or the server (a redirect's paths). Each such part is shown up to a fixed
// length with a mark that it was shortened, so a generated note with up to
// three parts is always inside NOTE_TEXT_MAX and the check below cannot fire
// from learn. A part that fits is left as it is.
export const NOTE_PART_MAX = 2000;
export function shortenNotePart(value) {
  const text = String(value);
  return text.length <= NOTE_PART_MAX ? text : `${text.slice(0, NOTE_PART_MAX)}… [shortened from ${text.length} characters]`;
}

/** The storage-layer check every note writer passes through. */
export function assertNoteTextBounded(text) {
  if (noteTooLong(text)) throw noteTooLongError(text.length);
}

// A stored note over the limit (a hand-edited file or an older build) stays
// valid. A request delivers its first characters and says by name that it was
// cut and how to read all of it. The cut is taken on the text the reader is
// given: callers pass the envelope after the credential scrub, so the whole
// note was scrubbed first, and the cut never divides a mask (as for response
// bodies). The text kept and the cut line together fit inside NOTE_TEXT_MAX,
// so a cut note is never over the limit again: a second pass (a refusal's
// known carried in a larger envelope) leaves it alone by its length. Nothing
// is decided by matching the note's text.
const CUT_COMMAND_MAX = 1024;
const cutLine = (at, command) => `\n[NOTE_CUT: this note is longer than ${NOTE_TEXT_MAX} characters and only its first ${at} are shown. Read all of it with ${command}.]`;

export function cutNoteText(text, showCommand) {
  if (!noteTooLong(text)) return text;
  const command = typeof showCommand === 'string' && showCommand.length <= CUT_COMMAND_MAX && !showCommand.includes('\n')
    ? showCommand : `${CLI_NAME} show`;
  // The line is measured with the widest count it can name.
  let at = cutOutsideMasks(text, NOTE_TEXT_MAX - cutLine(NOTE_TEXT_MAX, command).length);
  // Never end on the first half of a surrogate pair: step back one unit. The
  // unit is not ASCII, so it is not inside a mask, and the total only shrinks.
  const unit = text.charCodeAt(at - 1);
  if (at > 0 && unit >= 0xD800 && unit <= 0xDBFF) at -= 1;
  return `${text.slice(0, at)}${cutLine(at, command)}`;
}

function cutKnown(known) {
  if (!known || typeof known !== 'object' || Array.isArray(known)) return;
  if (Array.isArray(known.notes)) {
    // Stack facts come first in known.notes; the receipt counts them.
    const facts = known.stack_facts?.shown ?? 0;
    const stackShow = known.stack_facts?.show_command ?? `${CLI_NAME} show --scope stack`;
    const opShow = typeof known.op === 'string' ? `${CLI_NAME} show ${JSON.stringify(known.op)}` : `${CLI_NAME} show`;
    known.notes = known.notes.map((text, index) => cutNoteText(text, index < facts ? stackShow : opShow));
  }
  const account = known.account_facts;
  if (Array.isArray(account?.records)) {
    const show = account.show_command ?? `${CLI_NAME} show --scope account`;
    account.records = account.records.map(record => record && typeof record.text === 'string'
      ? { ...record, text: cutNoteText(record.text, show) } : record);
  }
}

/** The one cut every envelope path passes its presented (scrubbed) envelope
 * through: the envelope's known, each batch step's, and each known a refusal
 * carries by notes digest. Changes the envelope in place and returns it. */
export function cutDeliveredNotes(envelope) {
  if (!envelope || typeof envelope !== 'object') return envelope;
  cutKnown(envelope.known);
  if (Array.isArray(envelope.results)) for (const step of envelope.results) cutDeliveredNotes(step);
  const carried = envelope.error?.details?.known;
  if (carried && typeof carried === 'object' && !Array.isArray(carried)) for (const known of Object.values(carried)) cutKnown(known);
  return envelope;
}
