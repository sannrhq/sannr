// A stack's origin: one identifier per stack, generated once and then only
// read. It answers "whose API knowledge is this" independently of the stack's
// folder name, which two unrelated repositories can share.
//
// Where it lives. `stack.json` refuses unknown keys (STACK_KEY_UNKNOWN), so an
// origin there would make an older build refuse the whole stack. It lives in
// its own committed file beside it, `<stack folder>/origin.json`, which older
// builds never open and never rewrite. The file is written once, exclusively,
// and never replaced: a later read or write of the stack sees the same value.
//
// How it is generated.
// - A stack this build creates (stack add, connect, init/start with a
//   contract) gets a random UUID when its stack.json is first written.
// - A stack that already exists without one gets it on a write by this build
//   on a path that already starts git (ruling R9: no path gains a child
//   process): every CLI note or review write (the CLI always asks git for the
//   repository root), `stack move`, `migrate`, `stack import` (the source's origin), and through MCP
//   api_note_retire and api_context_record for a stack fact when the author
//   marker asks git for user.name. Reads never store it. That value is
//   derived once, so two clones of one repository that upgrade
//   separately store the same origin: a version 8 UUID from the SHA-256 of the
//   commit that first added the stack's stack.json (the oldest one reachable
//   from HEAD), the repository-relative path of that file, and the stack name.
//   Two unrelated repositories never share that commit, so a stack of the
//   same name in each gets a different origin. When no commit added the file
//   (not a Git repository, or the stack is not committed yet, so no other
//   clone can hold it) the origin is random. When the adding commit may exist
//   but cannot be read here (a shallow clone, or git missing, failing or
//   timing out inside a repository) nothing is stored: a random value would
//   disagree with another clone, and a later write where git can answer
//   supplies the origin.
// - A migration from the single-store layout derives the same way from the
//   commit that first added the migrated store or configuration file.
// - An imported stack has its source's stored origin. A source without one
//   gives none: the import starts no process to derive it, and the stack
//   never derives its own (see importedStack below).
// - The packaged read-only feedback stack has one fixed origin, the same in
//   every installation.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { safeOutputPath } from './output-path.mjs';
import { CONTEXT_BASENAME } from './brand.mjs';

// The knowledge file's import record key (IMPORT_RECORD_KEY in
// lib/stack-import.mjs, which imports this module).
const IMPORTED_KEY = 'imported_from';

export const STACK_ORIGIN_BASENAME = 'origin.json';
export const FEEDBACK_STACK_ORIGIN = '876099c0-0ceb-42da-b81b-ae295bf7f721';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_ORIGIN_BYTES = 4096;
const GIT_TIMEOUT_MS = 10_000;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const portable = value => value.split(sep).join('/');

export const validStackOrigin = value => typeof value === 'string' && UUID.test(value);
export const stackOriginBytes = origin => `${JSON.stringify({ v: 1, origin }, null, 2)}\n`;
// A migration that cannot derive the origin now records the source path it
// would have asked git about, so a later write derives exactly that value
// instead of one from its own migration commit (see ensureStackOrigin). The
// path is a git pathspec: plain, relative, and never pathspec magic.
export const validOriginSourcePath = value => typeof value === 'string' && value.length > 0 && value.length <= 512
  && !value.startsWith('/') && !value.startsWith(':') && !value.startsWith('-') && !/[\0-\x1f\x7f\\*?[]/u.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..');
export const pendingOriginBytes = from => `${JSON.stringify({ v: 1, derive_from: from }, null, 2)}\n`;

/** { state: 'stored', origin } | { state: 'pending', from } | { state: 'missing' }
 *  | { state: 'invalid' }. An invalid file is reported and left as it is; it is
 *  never replaced. A pending file is replaced only by the origin derived from
 *  its `derive_from` path. */
export function readStackOrigin(folder) {
  const path = join(folder, STACK_ORIGIN_BASENAME);
  let fd;
  try {
    try { lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return { state: 'missing' }; throw error; }
    // The folder must be a real directory and the file not a link. Its link
    // count is not checked: for an instant after writeOrigin links it into
    // place, its temporary name still points at it.
    safeOutputPath(folder, { directory: true, code: 'STACK_UNSAFE_PATH' });
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_ORIGIN_BYTES) return { state: 'invalid' };
    const buffer = Buffer.alloc(stat.size);
    let bytes = 0;
    while (bytes < buffer.length) { const count = readSync(fd, buffer, bytes, buffer.length - bytes, null); if (!count) break; bytes += count; }
    const value = JSON.parse(buffer.subarray(0, bytes).toString('utf8'));
    if (object(value) && value.v === 1 && Object.keys(value).length === 2 && validStackOrigin(value.origin)) return { state: 'stored', origin: value.origin };
    if (object(value) && value.v === 1 && Object.keys(value).length === 2 && validOriginSourcePath(value.derive_from))
      return { state: 'pending', from: value.derive_from, bytes: buffer.subarray(0, bytes).toString('utf8') };
    return { state: 'invalid' };
  } catch { return { state: 'invalid' }; }
  finally { if (fd !== undefined) closeSync(fd); }
}

// The derivation's answer must depend on the repository's history alone: not
// on the user's, the system's or the repository's git configuration, nor on
// this process's environment. Every call runs with:
// - an environment with no GIT_* variable from the caller (nothing redirects
//   the repository, index, object store, shallow file, namespace, pathspec
//   matching or configuration), no global or system configuration
//   (GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM point at the null device,
//   GIT_CONFIG_NOSYSTEM=1, and HOME and XDG_CONFIG_HOME at an empty path for a
//   git too old to honour GIT_CONFIG_GLOBAL), replace refs off
//   (GIT_NO_REPLACE_OBJECTS=1, --no-replace-objects), grafts off
//   (GIT_GRAFT_FILE at the null device), literal pathspecs
//   (GIT_LITERAL_PATHSPECS=1, --literal-pathspecs), no pager or prompt;
// - every repository-configurable setting that changes `log` output pinned
//   to stock git's default with -c (repository configuration is still read,
//   and -c wins over it), and again by a command-line flag where one exists.
// Aliases cannot replace the built-in `log` and `rev-parse` this runs.
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const EMPTY_HOME = join(tmpdir(), `.stack-origin-no-home-${process.pid}`);
const PINNED_CONFIG = ['log.follow=false', 'log.showRoot=true', 'log.showSignature=false', 'log.mailmap=false',
  'log.decorate=false', 'diff.renames=false', 'diff.external=', 'color.ui=false', 'core.pager=cat', 'notes.displayRef=']
  .flatMap(setting => ['-c', setting]);
const LOG_FLAGS = ['--root', '--no-renames', '--no-color', '--no-decorate', '--no-show-signature', '--no-notes', '--no-ext-diff', '--no-textconv'];
function gitEnvironment() {
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) if (!/^GIT_/iu.test(key) && !['PAGER', 'LESS'].includes(key)) environment[key] = value;
  return { ...environment, HOME: EMPTY_HOME, XDG_CONFIG_HOME: EMPTY_HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_CONFIG_SYSTEM: NULL_DEVICE, GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: NULL_DEVICE, GIT_LITERAL_PATHSPECS: '1',
    GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
}
function git(root, args) {
  const [command, ...rest] = args;
  return execFileSync('git', ['--no-pager', '--no-replace-objects', '--literal-pathspecs', ...PINNED_CONFIG, command,
    ...(command === 'log' ? LOG_FLAGS : []), ...rest], { cwd: root, encoding: 'utf8', timeout: GIT_TIMEOUT_MS,
    env: gitEnvironment(), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
}

// A `.git` entry in the directory or an ancestor: the stack may be committed
// even when git cannot be run to say so.
function underGit(root) {
  for (let current = resolve(root);; current = dirname(current)) {
    try { lstatSync(join(current, '.git')); return true; } catch { /* keep looking */ }
    if (dirname(current) === current) return false;
  }
}

/** The derived origin of a file's stack: { origin } from the commit that first
 *  added `path` (repository-relative to `root`), { pending: reason } when that
 *  commit may exist but cannot be read here (a shallow clone, or git missing,
 *  failing or timing out inside a repository), or {} when no commit added it. */
export function derivedStackOrigin(root, name, path) {
  let prefix, commit;
  try {
    if (git(root, ['rev-parse', '--is-inside-work-tree']).trim() !== 'true') return {};
    prefix = git(root, ['rev-parse', '--show-prefix']).trim();
  } catch { return underGit(root) ? { pending: 'git-unavailable' } : {}; }
  let shallow = false;
  try { shallow = git(root, ['rev-parse', '--is-shallow-repository']).trim() === 'true'; } catch { /* older git: treated as complete */ }
  if (shallow) return { pending: 'shallow' };
  let head = true;
  try { git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']); } catch { head = false; }
  if (head) {
    try { commit = git(root, ['log', '--diff-filter=A', '--format=%H', '--', path]).trim().split('\n').filter(Boolean).at(-1); }
    catch { return { pending: 'git-unavailable' }; }
  }
  if (!/^[0-9a-f]{40,64}$/.test(commit ?? '')) {
    // No commit reachable from HEAD added the file (or HEAD has no commit yet).
    // A random origin is right only if no other clone can hold this stack: if
    // any other ref here (another branch, a remote) added the file, a clone
    // that has it would derive a value, so store nothing yet.
    let elsewhere;
    try { elsewhere = git(root, ['log', '--all', '--diff-filter=A', '--format=%H', '-n', '1', '--', path]).trim(); }
    catch { return { pending: 'git-unavailable' }; }
    return elsewhere ? { pending: 'other-ref' } : {};
  }
  const hash = createHash('sha256').update(['stack-origin', 'v1', commit, posix.join(prefix, path), name].join('\0')).digest();
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return { origin: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}` };
}

/** The origin a stack without one receives now, or null when it must wait. */
export function originFor(root, name, path) {
  const derived = derivedStackOrigin(root, name, path);
  if (derived.origin) return derived.origin;
  return derived.pending ? null : randomUUID();
}

// Exclusive, complete create: the bytes go to a private temporary file that is
// then hard-linked into place, which fails if the name exists. A reader never
// sees a partial file, and when two writers race the first link wins; the
// other discards its value and returns the stored one.
function writeOrigin(folder, origin, bytes = stackOriginBytes(origin)) {
  const path = join(folder, STACK_ORIGIN_BASENAME);
  const temp = join(folder, `.${STACK_ORIGIN_BASENAME}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  // Nothing is ever written through an existing name, so only the folder is
  // checked; the link below refuses a name that exists, a link included.
  safeOutputPath(folder, { directory: true, code: 'STACK_UNSAFE_PATH' });
  try {
    writeFileSync(temp, bytes, { flag: 'wx' });
    try { linkSync(temp, path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { try { unlinkSync(temp); } catch { /* never created */ } }
  return readStackOrigin(folder);
}

// Replace a pending file with its derived origin. Every writer derives the
// same value from the same path and history, so when two race, both rename
// identical bytes; a file that is no longer the pending one is left alone.
function resolvePending(folder, pending, origin) {
  const path = join(folder, STACK_ORIGIN_BASENAME);
  const temp = join(folder, `.${STACK_ORIGIN_BASENAME}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  safeOutputPath(folder, { directory: true, code: 'STACK_UNSAFE_PATH' });
  try {
    writeFileSync(temp, stackOriginBytes(origin), { flag: 'wx' });
    const now = readStackOrigin(folder);
    if (now.state === 'pending' && now.bytes === pending.bytes) renameSync(temp, path);
  } finally { try { unlinkSync(temp); } catch { /* renamed or never created */ } }
  return readStackOrigin(folder);
}

/** The origin for a stack whose source file is `from`, or, when git cannot
 *  answer now, the pending file that lets a later write derive the same one. */
function originOrPending(root, name, from) {
  const derived = derivedStackOrigin(root, name, from);
  if (derived.origin) return { bytes: stackOriginBytes(derived.origin) };
  if (derived.pending) return validOriginSourcePath(from) ? { bytes: pendingOriginBytes(from), pending: true } : null;
  return { bytes: stackOriginBytes(randomUUID()) };
}
export function migrationOriginBytes(root, name, from) { return originOrPending(root, name, from)?.bytes ?? null; }

/** A layout move (`migrate` from a renamed product directory) carries named
 *  stacks to new paths. Each moved stack without an origin gets the one
 *  derived from its stack.json as it was before the move, so clones that
 *  migrate and commit separately agree. `moves` are { from, to } paths
 *  relative to `root`; `collection` is the stacks directory. */
export function storeMovedStackOrigins(root, moves, collection) {
  const stored = [];
  for (const { from, to } of moves) {
    const parts = to.split('/'), base = collection.split('/');
    if (parts.length !== base.length + 2 || parts.at(-1) !== 'stack.json' || parts.slice(0, base.length).join('/') !== collection) continue;
    const name = parts.at(-2), folder = join(root, ...parts.slice(0, -1));
    try {
      if (readStackOrigin(folder).state !== 'missing' || importedStack(folder)) continue;
      const next = originOrPending(root, name, from);
      if (next && writeOrigin(folder, null, next.bytes).state !== 'missing') stored.push(name);
    } catch { /* a later write retries */ }
  }
  return stored;
}

/** Store a given origin (an imported stack's, from its source); keep one
 *  already in the folder. */
export function storeStackOrigin(folder, origin) {
  if (!validStackOrigin(origin)) return readStackOrigin(folder);
  const current = readStackOrigin(folder);
  return current.state === 'missing' ? writeOrigin(folder, origin) : current;
}

// An imported stack's origin is its source's. When the source had none, the
// stack waits for an import that brings one; it never derives its own from
// this repository's history, which would name this copy, not the source.
function importedStack(folder) {
  try {
    const path = join(folder, CONTEXT_BASENAME);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return false;
    const record = JSON.parse(readFileSync(path, 'utf8'))?.[IMPORTED_KEY];
    return record !== null && typeof record === 'object' && typeof record.source === 'string';
  } catch { return false; }
}

/** Give a new stack its random origin; keep one already in its folder. */
export function createStackOrigin(folder) {
  const current = readStackOrigin(folder);
  return current.state === 'missing' ? writeOrigin(folder, randomUUID()) : current;
}

/** True when the note author marker (authorMarker in lib/context.mjs) asks
 *  git for user.name, which it does unless API_AUTHOR names the author. A
 *  write path that reaches git only through that marker may derive an origin
 *  only when this holds, so no path gains a child process it did not start. */
export const authorMarkerRunsGit = () => !process.env.API_AUTHOR?.trim();

/** The scope's stack gets its origin now if it has none (see below). */
export function ensureScopeOrigin(scope) {
  if (!scope?.folder || scope.builtin || scope.readOnly) return null;
  return ensureStackOrigin(scope.root, scope.folder, scope.stack);
}

/** Give an existing stack its origin now if it has none. Callers are the write
 *  paths listed at the top of this file. Never
 *  replaces a stored or invalid file. A failure here never fails the write
 *  that triggered it: the stack keeps working and a later write retries. */
export function ensureStackOrigin(root, folder, name) {
  try {
    const current = readStackOrigin(folder);
    if (!['missing', 'pending'].includes(current.state) || importedStack(folder)) return current;
    // A pending stack derives only from its recorded source path, and only a
    // derived value: never random, since its clones share the pending file.
    if (current.state === 'pending') {
      const derived = derivedStackOrigin(root, name, current.from);
      return derived.origin ? resolvePending(folder, current, derived.origin) : current;
    }
    const origin = originFor(root, name, portable(relative(root, join(folder, 'stack.json'))));
    return origin ? writeOrigin(folder, origin) : current;
  } catch { return { state: 'missing' }; }
}
