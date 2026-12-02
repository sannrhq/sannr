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
// A stack gets an origin in exactly two ways:
// - when this build creates it (stack add, connect, init/start with a
//   contract, or an import of Postman environment files that finds no stack
//   under the name): a random UUID, written as its stack.json is first
//   written;
// - by `stack import`: the source's stored origin (lib/stack-import.mjs).
// Nothing else writes one. A stack that exists without an origin (created by
// an earlier version, migrated from an older layout, or imported from a
// source without one) keeps none. The packaged read-only feedback stack has
// one fixed origin, the same in every installation.
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeOutputPath } from './output-path.mjs';

export const STACK_ORIGIN_BASENAME = 'origin.json';
export const FEEDBACK_STACK_ORIGIN = '876099c0-0ceb-42da-b81b-ae295bf7f721';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_ORIGIN_BYTES = 4096;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export const validStackOrigin = value => typeof value === 'string' && UUID.test(value);
const stackOriginBytes = origin => `${JSON.stringify({ v: 1, origin }, null, 2)}\n`;

/** { state: 'stored', origin } | { state: 'missing' } | { state: 'invalid' }.
 *  Anything but `{"v": 1, "origin": "<uuid>"}` is invalid; an invalid file is
 *  left as it is and never replaced. */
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
    return object(value) && value.v === 1 && Object.keys(value).length === 2 && validStackOrigin(value.origin)
      ? { state: 'stored', origin: value.origin } : { state: 'invalid' };
  } catch { return { state: 'invalid' }; }
  finally { if (fd !== undefined) closeSync(fd); }
}

// Exclusive, complete create: the bytes go to a private temporary file that is
// then hard-linked into place, which fails if the name exists. A reader never
// sees a partial file, and when two writers race the first link wins; the
// other discards its value and returns the stored one.
function writeOrigin(folder, origin) {
  const path = join(folder, STACK_ORIGIN_BASENAME);
  const temp = join(folder, `.${STACK_ORIGIN_BASENAME}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  // Nothing is ever written through an existing name, so only the folder is
  // checked; the link below refuses a name that exists, a link included.
  safeOutputPath(folder, { directory: true, code: 'STACK_UNSAFE_PATH' });
  try {
    writeFileSync(temp, stackOriginBytes(origin), { flag: 'wx' });
    try { linkSync(temp, path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { try { unlinkSync(temp); } catch { /* never created */ } }
  return readStackOrigin(folder);
}

/** A new stack's origin: random, unless its folder already holds one. */
export function createStackOrigin(folder) {
  const current = readStackOrigin(folder);
  return current.state === 'missing' ? writeOrigin(folder, randomUUID()) : current;
}

/** An imported stack's origin: the source's, unless the folder already holds
 *  one (which is kept). */
export function storeStackOrigin(folder, origin) {
  const current = readStackOrigin(folder);
  return current.state === 'missing' && validStackOrigin(origin) ? writeOrigin(folder, origin) : current;
}
