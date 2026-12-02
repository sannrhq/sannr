// Bounded lexical boundaries only; never a JavaScript evaluator. Unsupported
// compound statements remain whole, so assertions inside if/try/loops cannot
// turn into unconditional checks. Strings and comments never create syntax.
export function scriptUnits(source) { return split(source, false); }

/** The same units with their place in the source: `at[k]` is the source index
 * of the unit text's k-th character, so a caller can name the lines a
 * statement came from without the text ever being altered. */
export function scriptUnitSpans(source) { return split(source, true); }

function split(source, located) {
  const out = [];
  let text = "", at = [], quote = null, escape = false, line = false, block = false;
  let round = 0, square = 0, curly = 0, regexClass = false;
  const put = (c, i) => { text += c; if (located) at.push(i); };
  const flush = () => {
    const unit = text.trim();
    if (unit) {
      const lead = text.length - text.trimStart().length;
      out.push(located ? { text: unit, at: at.slice(lead, lead + unit.length) } : unit);
    }
    text = ""; at = [];
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i], next = source[i + 1];
    if (line) { if (c === "\n") { line = false; put("\n", i); } continue; }
    if (block) { if (c === "*" && next === "/") { block = false; put(" ", i); i++; } continue; }
    if (quote) {
      put(c, i);
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (quote === "/" && c === "[") regexClass = true;
      else if (quote === "/" && c === "]") regexClass = false;
      else if (c === quote && !regexClass) quote = null;
      continue;
    }
    if (c === "/" && next === "/") { line = true; i++; continue; }
    if (c === "/" && next === "*") { block = true; i++; continue; }
    if (c === "/" && /[(\[=,:!&|?;{]$/.test(text.trimEnd())) { quote = "/"; regexClass = false; put(c, i); continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; put(c, i); continue; }
    if (c === "(") round++;
    if (c === ")") round--;
    if (c === "[") square++;
    if (c === "]") square--;
    if (c === "{") curly++;
    if (c === "}") curly--;
    if ((c === ";" || c === "\n") && round === 0 && square === 0 && curly === 0) flush();
    else put(c, i);
  }
  flush();
  return out;
}

// Where a regular expression literal may begin: after an opening bracket, a
// comma or an operator. The same rule the statement splitter above uses.
const regexMayStart = (before) => /[(\[=,:!&|?;{]$/.test(before.trimEnd());

/** Index of the parenthesis that closes the one at `open`, or -1. Strings,
 * template text and regular expression literals are opaque. Lexical only. */
export function closingParen(source, open) {
  let depth = 0, quote = null, escape = false, regexClass = false;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (quote === "/" && c === "[") regexClass = true;
      else if (quote === "/" && c === "]") regexClass = false;
      else if (c === quote && !regexClass) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
    if (c === "/" && regexMayStart(source.slice(open, i))) { quote = "/"; regexClass = false; continue; }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") { depth--; if (depth === 0) return c === ")" ? i : -1; }
  }
  return -1;
}

/** Split argument source at its top-level commas. `null` when a bracket or a
 * quote never closes. An empty argument list is `[]`. */
export function topLevelArgs(source) {
  const out = [];
  let text = "", depth = 0, quote = null, escape = false, regexClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      text += c;
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (quote === "/" && c === "[") regexClass = true;
      else if (quote === "/" && c === "]") regexClass = false;
      else if (c === quote && !regexClass) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; text += c; continue; }
    if (c === "/" && (!text.trim() || regexMayStart(text))) { quote = "/"; regexClass = false; text += c; continue; }
    if (c === "(" || c === "[" || c === "{") depth++;
    if (c === ")" || c === "]" || c === "}") depth--;
    if (depth < 0) return null;
    if (c === "," && depth === 0) { out.push(text.trim()); text = ""; continue; }
    text += c;
  }
  if (quote || depth !== 0) return null;
  if (text.trim() || out.length) out.push(text.trim());
  return out.some((arg) => !arg) ? null : out;
}

/** Read a dotted call chain such as `.to.be.an("array").that.is.not.empty`
 * into `[{ name, args }]`: `args` is `null` for a bare word and the list of
 * argument source texts for a call. Returns `null` for anything else, so a
 * caller never mistakes arbitrary JavaScript for a chain. */
export function chainTokens(source) {
  const out = [];
  let i = 0;
  const space = () => { while (i < source.length && /\s/.test(source[i])) i++; };
  for (;;) {
    space();
    if (i >= source.length) return out.length ? out : null;
    if (source[i] === ";" && !source.slice(i + 1).trim()) return out.length ? out : null;
    if (source[i] !== ".") return null;
    i++; space();
    const word = /^[A-Za-z_$][\w$]*/.exec(source.slice(i));
    if (!word) return null;
    i += word[0].length; space();
    if (source[i] !== "(") { out.push({ name: word[0], args: null }); continue; }
    const close = closingParen(source, i);
    if (close < 0) return null;
    const args = topLevelArgs(source.slice(i + 1, close));
    if (!args) return null;
    out.push({ name: word[0], args });
    i = close + 1;
  }
}

/** The source with comments and the contents of quoted strings blanked, so a
 * word inside a test name is not read as code. Template literals are kept
 * whole: they can carry code. Lengths and line breaks are preserved. */
export function codeOutsideStrings(source) {
  let out = "", quote = null, escape = false, line = false, block = false, regexClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i], next = source[i + 1];
    if (line) { if (c === "\n") { line = false; out += c; } else out += " "; continue; }
    if (block) { if (c === "*" && next === "/") { block = false; i++; out += "  "; } else out += c === "\n" ? c : " "; continue; }
    if (quote) {
      const closes = !escape && c === quote && !regexClass;
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (quote === "/" && c === "[") regexClass = true;
      else if (quote === "/" && c === "]") regexClass = false;
      if (closes) quote = null;
      out += closes || quote === "`" || c === "\n" ? c : " ";
      continue;
    }
    if (c === "/" && next === "/") { line = true; i++; out += "  "; continue; }
    if (c === "/" && next === "*") { block = true; i++; out += "  "; continue; }
    if (c === "/" && regexMayStart(out)) { quote = "/"; regexClass = false; out += c; continue; }
    if (c === '"' || c === "'" || c === "`") quote = c;
    out += c;
  }
  return out;
}

export function staticString(source) {
  if (source[0] === '"') {
    try { const value = JSON.parse(source); return typeof value === "string" ? value : null; } catch { return null; }
  }
  const quote = source[0];
  if ((quote !== "'" && quote !== "`") || source.at(-1) !== quote) return null;
  const body = source.slice(1, -1);
  if (quote === "`" && body.includes("${")) return null;
  // Refuse complex escapes rather than interpret JavaScript literals.
  let value = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === quote || c === "\n" || c === "\r") return null;
    if (c !== "\\") { value += c; continue; }
    const escaped = body[++i];
    if (!escaped || !"\\'\"`nrt".includes(escaped)) return null;
    value += ({ n: "\n", r: "\r", t: "\t" })[escaped] ?? escaped;
  }
  return value;
}
