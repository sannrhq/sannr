// The substring scrub a request uses for credential values: each value, its
// JSON-escaped, URI-encoded and base64 forms, replaced in place by [redacted],
// the rest of the text left readable. lib/client.mjs builds its envelope
// scrub on these; context repair presents a lesson at risk with them.

// Belt and braces: even though we never deliberately emit credentials, scrub any
// literal secret value out of anything we are about to persist or return.
// A backstop, so it errs toward catching more. A secret can be reflected
// transformed — url-encoded in a redirect Location, base64 in a basic-auth
// echo — and a literal-substring scrub would miss those. Cheap to also strip
// the common encodings of each secret. (No live path currently emits a secret
// transformed; this is defence in depth, per the 2026-08-14 red-team.)
export const scrubForms = (v) => {
  const forms = new Set([v]);
  try { forms.add(JSON.stringify(v).slice(1, -1)); } catch { /* non-serialisable */ }
  try { forms.add(encodeURIComponent(v)); } catch { /* non-encodable */ }
  try { forms.add(Buffer.from(v).toString("base64")); } catch { /* non-encodable */ }
  return [...forms].filter((f) => f && f.length >= 6);   // never redact trivially short strings
};
export const substringForms = values => [...new Set(values.flatMap(value => [
  ...scrubForms(value), ...(typeof value === 'string' && value.length > 0 && value.length < 6 ? [value] : []),
]))].sort((a, b) => b.length - a.length);
export const scrubSubstrings = (forms, value) => forms.reduce((text, secret) => text.split(secret).join('[redacted]'), value);
