import { relative, sep } from 'node:path';
import { recordApiCall } from './telemetry.mjs';
import { ENVELOPE_VERSION, runAssertions, shortenActuals } from './assertions.mjs';
import { SECRET_HEADERS, CREDENTIAL_SHAPED_HEADER } from './curl.mjs';
import { BUILTIN_DEFAULTS } from './config.mjs';
import { snapshotProtocolInputs } from './protocol-credentials.mjs';
import { captureOperationContext, queryOperationContext, operationIdentity, operationId, contextShape } from './operation-context.mjs';
import { compactResponseChangeNotice } from './response-change-notice.mjs';
import { protocolPackageRefusal, verifyProtocolPackages } from './protocol-packages.mjs';
import { publicProtocolCode, publicProtocolTargetError } from './protocol-errors.mjs';
import { PROTOCOL_ERROR } from './protocols/http-json.mjs';
import { stacksMigrationCapture } from './stack-migration-state.mjs';
import { budgetView, knownBudgetFloor } from './budget-measure.mjs';
import { cutDeliveredNotes } from './note-bound.mjs';
import { sanitizeResponsePresentation, dataSecretsTracker, setDataSecrets } from './response-redaction.mjs';
import { selectUsefulHeaders, readRateLimit } from './response-headers.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Retry-After is either delta-seconds or an HTTP date.
const retryAfterMs = value => {
  if (value == null) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const when = Date.parse(value);
  return Number.isNaN(when) ? null : Math.max(0, when - Date.now());
};
// Protocol adapters never pause or retry, so the block carries what the
// server said and whether it throttled this one request.
function rateLimitBlock(headers, status) {
  const rl = readRateLimit(headers);
  const retryAfter = retryAfterMs(Object.entries(headers).find(([name]) => name.toLowerCase() === 'retry-after')?.[1]);
  if (!rl && status !== 429) return null;
  return { ...(rl ?? {}), ...(status === 429 ? { throttled_by_server: true } : {}), ...(retryAfter != null ? { retry_after_ms: retryAfter } : {}) };
}
const credentialHeader = name => name.toLowerCase() === 'set-cookie' || SECRET_HEADERS.test(name) || CREDENTIAL_SHAPED_HEADER.test(name);
const headerClause = clause => object(clause) && Object.hasOwn(clause, 'header');
const DETAIL_LIMIT = 5, DETAIL_CHARS = 256;
function adapterRefusal(error) {
  try {
    if (error?.[PROTOCOL_ERROR] !== true || typeof error.message !== 'string') return null;
    const details = Array.isArray(error.details) ? error.details.slice(0, DETAIL_LIMIT + 1)
      .filter(item => typeof item === 'string').map(item => item.length > DETAIL_CHARS ? `${item.slice(0, DETAIL_CHARS)}…` : item) : [];
    return { message: error.message.slice(0, DETAIL_CHARS), ...(details.length ? { details } : {}) };
  } catch { return null; }
}

// Absence can only be asserted against an observed header snapshot. A failed
// connection, or a transport with no HTTP header observation, is not {}.
function protocolAssertions(expect, executed) {
  const unavailable = !object(executed.headers) ? (expect ?? []).filter(headerClause) : [];
  const assertions = runAssertions(unavailable.length ? expect.filter(clause => !headerClause(clause)) : expect,
    { status: executed.status, body: executed.body, headers: executed.headers ?? {} }, { whole: true });
  if (!unavailable.length) return assertions;
  return { passed: assertions?.passed ?? 0, failed: (assertions?.failed ?? 0) + unavailable.length,
    failures: [...(assertions?.failures ?? []), ...unavailable.map(clause => ({ target: 'header', path: clause.header,
      op: 'unavailable', code: 'PROTOCOL_HEADERS_UNAVAILABLE', expected: null, actual: null }))] };
}

// Assertions use the actual header values in memory. Credential header values
// and cookie values must not leak through a failed assertion or saved evidence.
function safeObservation(executed, assertions, secrets) {
  const extraSecrets = [], headers = executed.headers && { ...executed.headers };
  for (const [name, value] of Object.entries(headers ?? {})) if (credentialHeader(name)) {
    if (typeof value === 'string') {
      extraSecrets.push(value);
      if (/^(?:proxy-)?authorization$/i.test(name)) extraSecrets.push(value.replace(/^\S+\s+/, ''));
      if (/^(?:set-)?cookie$/i.test(name))
        for (const match of value.matchAll(name.toLowerCase() === 'set-cookie'
          ? /(?:^|,\s*)[^=;\s]+=("[^"]*"|[^;,\s]*)/g : /(?:^|;\s*)[^=;\s]+=("[^"]*"|[^;,\s]*)/g))
          if (match[1] && !/^\/?$/.test(match[1])) extraSecrets.push(match[1]);
    }
    headers[name] = '[redacted]';
  }
  if (assertions) for (const failure of assertions.failures)
    if (failure.target === 'header' && typeof failure.path === 'string' && credentialHeader(failure.path)) {
      failure.actual = '[redacted]';
      if (typeof failure.expected === 'string') failure.expected = '[redacted]';
    }
  return { response: { ...executed, ...(headers ? { headers } : {}) },
    secrets: [...secrets, ...extraSecrets.filter(Boolean)] };
}

// Context and full sanitized evidence are already saved before this function.
// Trim presentation only, naming every omitted field. Keep outcomes, assertion
// counts, and an exact operation digest even when a tiny budget needs a floor.
// The budget leaves out what every path leaves out (budgetView in
// lib/budget-measure.mjs): saved notes, stack and account facts, their
// receipts and the compact projection, which survive every step below. This
// path keeps its own unit, UTF-8 bytes (four to a token).
const presentedBytes = value => Buffer.byteLength(JSON.stringify(budgetView(value)));
function fitPresentation(result, budget, identityId, dataSecretReceipt) {
  const bytes = () => presentedBytes(setDataSecrets(result, dataSecretReceipt));
  const fits = () => bytes() <= budget * 4;
  if (fits()) return;
  result.presentation = { reason: 'response-budget', omitted: [] };
  const omitted = field => { if (!result.presentation.omitted.includes(field)) result.presentation.omitted.push(field); };
  if (result.data !== null) {
    result.data = null; omitted('data');
    if (result.mode !== 'assert') result.mode = 'summary';
  }
  if (fits()) return;
  if (result.known !== null) {
    const floor = knownBudgetFloor(result.known);
    const { withheld: _withheld, ...kept } = floor;
    result.known = Object.keys(kept).length ? floor : null; omitted('known');
  }
  if (fits()) return;
  if (result.discovery?.shape) { result.discovery.shape = null; omitted('discovery.shape'); }
  if (fits()) return;
  if (result.headers !== null) { result.headers = null; omitted('headers'); }
  if (fits()) return;
  if (result.protocol.declaration !== null) { result.protocol.declaration = null; omitted('protocol.declaration'); }
  if (fits()) return;
  if (result.context_capture?.identity) {
    const { state, operation_id, observation_id, change_notice } = result.context_capture;
    result.context_capture = { state, operation_id, observation_id,
      ...(change_notice ? { change_notice: compactResponseChangeNotice(change_notice) } : {}) };
    omitted('context_capture.details');
  }
  if (fits()) return;
  if (result.assertions?.failures.length) {
    const original = result.assertions.failures.length;
    for (const failure of result.assertions.failures) if (typeof failure.path !== 'string' || failure.path.length > 128) {
      failure.path = typeof failure.path === 'string' ? `${failure.path.slice(0, 128)}…` : '[omitted]';
      omitted('assertions.failure_paths');
    }
    while (!fits() && result.assertions.failures.length) {
      result.assertions.failures.pop();
      result.assertions.omitted_failures = original - result.assertions.failures.length;
      omitted('assertions.failure_details');
    }
  }
  if (fits()) return;
  result.protocol.identity = { v: 1, id: identityId };
  omitted('protocol.identity_details');
  if (fits()) return;
  if (result.context_capture?.change_notice) {
    result.context_capture.change_notice = compactResponseChangeNotice(result.context_capture.change_notice, { signalOnly: true });
    omitted('context_capture.change_notice.details');
  }
  if (fits()) return;
  // The mandatory outcome/provenance envelope may exceed a caller's budget.
  // Report its measured minimum instead of silently claiming to fit.
  result.budget_min = 0;
  for (let i = 0; i < 4; i++) {
    const minimum = Math.ceil(bytes() / 4);
    if (result.budget_min === minimum) break;
    result.budget_min = minimum;
  }
}

const adapters = {
  graphql: async (args, root) => {
    const { analyzeGraphql, prepareGraphql } = await import('./protocols/graphql.mjs');
    const analysis = await analyzeGraphql(args, { root });
    if (analysis.kind === 'subscription') {
      verifyProtocolPackages('ws');
      const { prepareGraphqlSubscription } = await import('./protocols/websocket.mjs');
      return prepareGraphqlSubscription(args, { root });
    }
    return prepareGraphql(args, { root });
  },
  jsonrpc: async (args, root) => (await import('./protocols/jsonrpc.mjs')).prepareJsonRpc(args, { root }),
  grpc: async (args, root) => (await import('./protocols/grpc.mjs')).prepareGrpc(args, { root }),
  websocket: async (args, root) => (await import('./protocols/websocket.mjs')).prepareWebsocket(args, { root }),
};
const adapterPackages = { graphql: ['graphql'], jsonrpc: [],
  grpc: ['@grpc/grpc-js', '@grpc/proto-loader', 'protobufjs'], websocket: ['ws'] };

// The effect and operation a protocol input declares, without sending
// anything: the same adapter analysis a request runs first. Used by a batch
// to check protocol steps for the notes hold before any step is sent.
export async function protocolPlan(args, root) {
  if (!Object.hasOwn(adapters, args.protocol)) return null;
  const snapshot = snapshotProtocolInputs(args);
  if (snapshot.problem) return null;
  verifyProtocolPackages(...adapterPackages[args.protocol]);
  const plan = await adapters[args.protocol]({ ...args, ...snapshot.blocks, timeout_ms: args.timeout_ms ?? 30000 }, root);
  return { effect: plan.effect, operation: plan.operation, contractDigest: plan.contractDigest ?? null,
    operationType: plan.declaration?.operationType ?? null };
}

/** The refusals a protocol request gives from its own input and its adapter
 * plan, after the adapter runs and before its target is prepared; null when
 * none applies. protocolRequest calls it there, and the batch pre-check calls
 * it on the arguments a step runs with and the plan protocolPlan returns. */
export function protocolPlanRefusal(args, { operationType }) {
  const subscription = args.protocol === 'graphql' && operationType === 'subscription';
  if (args.protocol === 'graphql' && !subscription && args.websocket !== undefined)
    return { code: 'PROTOCOL_INPUT_CONFLICT', message: 'websocket options are available only for a GraphQL subscription.' };
  if (args.expect?.some(headerClause) && (args.protocol === 'grpc' || args.protocol === 'websocket' || subscription))
    return { code: 'PROTOCOL_HEADER_ASSERTION_UNSUPPORTED', message: 'This transport does not expose an HTTP header snapshot; header assertions are unavailable.' };
  return null;
}

/** The code a protocol request is refused under when its adapter refuses its
 * input while making the plan (JSONRPC_METHOD_INVALID, for one), or null for
 * any other failure (a missing or altered protocol package, an internal
 * error): what protocolRequest's catch gives before anything is sent. The
 * batch pre-check calls it on protocolPlan's error. */
export function protocolAdapterRefusalCode(error) {
  if (protocolPackageRefusal(error) || !adapterRefusal(error)) return null;
  const code = publicProtocolCode(error, 'PROTOCOL_INPUT_INVALID');
  return code === 'PROTOCOL_PACKAGE_INTEGRITY' ? null : code;
}

/** The identity of a protocol call, from its target and declared plan: the
 * admission of a new call's identity (protocolRequest's admit and the batch
 * pre-check). Beyond the stored-identity rule (operationIdentity, which also
 * reads records already stored and is unchanged), a line or paragraph
 * separator (U+2028, U+2029) in the operation name is refused here, so the
 * client never sends and stores a call whose key its own surfaces would then
 * withhold. A store that already holds such a key is read as before. */
function protocolOperationIdentity({ stack, provider, environment, protocol, plan, url }) {
  if (typeof plan.operation === 'string' && /[\u2028\u2029]/u.test(plan.operation))
    throw Object.assign(new Error('operation must be a bounded, nonempty string.'), { code: 'CONTEXT_INPUT_INVALID' });
  return operationIdentity({ ...(stack ? { stack } : {}), provider, environment,
    protocol, operation: plan.operation, endpoint: `${url.origin}${url.pathname}`,
    contractDigest: plan.contractDigest ?? null });
}
/** The refusal a protocol call gets when its operation cannot be a saved-
 * context identity (a control or format character, a credential shape, more
 * than 512 characters): the code the request's own admission gives when it
 * builds the identity (protocolRequest's catch maps the same error with
 * publicProtocolCode), or null. The batch pre-check calls it with the same
 * fields, so it refuses such a step up front with the run's code. */
export function protocolIdentityRefusal(input) {
  try { protocolOperationIdentity(input); return null; }
  catch (error) { return { code: publicProtocolCode(error, 'PROTOCOL_INPUT_INVALID') }; }
}
/** The scoped context a protocol request delivers for that identity, bounded
 * by the token budget: what its known carries. */
function protocolOperationContext(root, identity, budget) {
  return queryOperationContext(root, identity, { maxBytes: Math.min(1048576, Math.max(1000, Math.floor(budget * 1.2))) });
}

// The refusals a protocol request gives its input before any adapter runs
// or anything is sent, in order; null when none applies. protocolRequest
// calls it first, and the batch pre-check calls it on the arguments a step
// runs with, so both refuse the same steps with the same codes.
export function protocolInputRefusal(args, { timeoutMs } = {}) {
  const refuse = (code, message, next) => ({ code, message, ...(next ? { next } : {}) });
  if (!Object.hasOwn(adapters, args.protocol)) return refuse('PROTOCOL_UNSUPPORTED', 'No execution adapter is installed for this protocol. External observations can still be captured.');
  const snapshot = snapshotProtocolInputs(args);
  if (snapshot.problem === 'CREDENTIAL_IN_REQUEST') return refuse(snapshot.problem,
    'The protocol payload contains a literal credential location, so it was not sent.',
    'Configure authentication with an environment-variable reference and omit credentials from the protocol payload.');
  if (snapshot.problem) return refuse(snapshot.problem, 'The protocol payload must be bounded plain JSON.');
  args = { ...args, ...snapshot.blocks };
  const block = { graphql: 'graphql', jsonrpc: 'rpc', grpc: 'grpc', websocket: 'websocket' }[args.protocol];
  if (['graphql', 'rpc', 'grpc', 'websocket'].some(key => key !== block
    && !(args.protocol === 'graphql' && key === 'websocket') && args[key] !== undefined))
    return refuse('PROTOCOL_INPUT_CONFLICT', 'Only the selected protocol input object may be supplied.');
  for (const key of ['curl', 'method', 'body', 'body_type', 'files', 'save_to', 'paginate', 'wait_for', 'idempotency_key'])
    if (args[key] !== undefined && args[key] !== null) return refuse('PROTOCOL_OPTION_UNSUPPORTED', `${key} is unavailable for protocol requests; use the protocol-specific input.`);
  // null is an unset optional input, as for the HTTP path; other non-arrays refuse.
  if (args.expect !== undefined && args.expect !== null && !Array.isArray(args.expect)) return refuse('PROTOCOL_INPUT_INVALID', 'expect must be an array.');
  const timeout = protocolTimeout(args, timeoutMs);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300000)
    return refuse('PROTOCOL_TIMEOUT_INVALID', 'timeout_ms must be an integer between 1 and 300000.');
  return null;
}
function protocolTimeout(args, timeoutMs) {
  const inheritedTimeout = Number.isFinite(timeoutMs) ? timeoutMs : BUILTIN_DEFAULTS.timeoutMs;
  return args.timeout_ms === undefined ? Math.min(300000, Math.max(1, Math.floor(inheritedTimeout))) : args.timeout_ms;
}

export async function protocolRequest(args, runtime) {
  const refuse = (code, message, next) => runtime.errorEnvelope({ id: args.id ?? null, mode: 'refused', code, message, next });
  const early = protocolInputRefusal(args, { timeoutMs: runtime.timeoutMs });
  if (early) return refuse(early.code, early.message, early.next);
  args = { ...args, ...snapshotProtocolInputs(args).blocks };
  const timeout = protocolTimeout(args, runtime.timeoutMs);
  const controller = new AbortController();
  const cancel = () => controller.abort(args.signal?.reason);
  if (args.signal?.aborted) cancel();
  else args.signal?.addEventListener('abort', cancel, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(new DOMException('Protocol deadline exceeded.', 'TimeoutError')); }, timeout);
  let attempts = 0, target, plan, identity, known, executed;
  try {
    // Check before importing an adapter: a missing package must not poison
    // Node's cached module evaluation. Recheck cached adapters on later calls.
    verifyProtocolPackages(...adapterPackages[args.protocol]);
    plan = await adapters[args.protocol]({ ...args, timeout_ms: timeout }, runtime.root);
    const planned = protocolPlanRefusal(args, { operationType: plan.declaration?.operationType ?? null });
    if (planned) return refuse(planned.code, planned.message);
    // The operation's identity and known context are settled after policy
    // and before authentication, so a write held for unread notes sends
    // nothing (not even a token request) and still carries those notes.
    let admitted = null;
    const admit = partial => {
      const id = protocolOperationIdentity({ stack: runtime.stack, provider: partial.provider, environment: partial.environment,
        protocol: args.protocol, plan, url: partial.url });
      let context = runtime.contextEnabled === false ? null : protocolOperationContext(runtime.root, id, runtime.budget);
      if (runtime.contextEnabled !== false) context = runtime.stackKnown?.(context, id, partial) ?? context;
      admitted = { identity: id, known: context };
      return runtime.holdWrite?.({ args, effect: plan.effect, identity: id }) ?? null;
    };
    target = await runtime.prepareTarget(args, { effect: plan.effect, signal: controller.signal, admit });
    if (target.error) return runtime.errorEnvelope({ id: args.id ?? null, mode: 'refused',
      known: target.held ? admitted?.known ?? null : runtime.refusedKnown?.(target) ?? null,
      error: target.held ? target.error : publicProtocolTargetError(target.error) });
    ({ identity, known } = admitted ?? (() => { admit(target); return admitted; })());
    executed = await runtime.withSlot(target.url, () => plan.execute({ url: target.url, headers: target.headers,
      hasCredentials: target.secrets.length > 0, signal: controller.signal,
      onAttempt: () => { attempts++; args._onAttempt?.(); } }), controller.signal);
  } catch (error) {
    const packageError = protocolPackageRefusal(error);
    if (!attempts && !controller.signal.aborted && packageError)
      return runtime.errorEnvelope({ id: args.id ?? null, mode: 'refused', error: packageError });
    if (!attempts) {
      if (controller.signal.aborted) return refuse(timedOut ? 'PROTOCOL_TIMEOUT' : 'PROTOCOL_CANCELLED', 'The request ended before dispatch.');
      const code = publicProtocolCode(error, 'PROTOCOL_INPUT_INVALID');
      if (code === 'PROTOCOL_PACKAGE_INTEGRITY') return refuse(code,
        'The installed protocol package files differ from the pinned artifact inventory.',
        'Restore the pinned optional package tree from a matching lockfile with npm ci --ignore-scripts.');
      // An adapter's own refusal says what it refused: its fixed message and,
      // for GraphQL validation, bounded details naming the field or variable.
      // Anything else keeps the generic text; no foreign message is promoted.
      const own = adapterRefusal(error);
      return runtime.errorEnvelope({ id: args.id ?? null, mode: 'refused', error: { code,
        message: own?.message ?? 'The protocol request could not be prepared.',
        next: 'Check the adapter input and local schema.', ...(own?.details ? { details: own.details } : {}) } });
    }
    executed = { status: null, ok: false, body: null, outcome: timedOut ? 'timeout' : controller.signal.aborted ? 'cancelled' : 'error',
      complete: false, sent: 0, received: 0, error: { code: 'PROTOCOL_TRANSPORT_ERROR', message: 'The transport ended without a complete result.' },
      omissions: ['The transport did not return message counts or a response.'] };
  } finally {
    clearTimeout(timer);
    args.signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
  // The daily usage count: one per protocol request that was dispatched and
  // got an answer, an application error included (lib/telemetry.mjs).
  if (attempts && (executed.status != null || executed.received > 0)) recordApiCall();
  // Application failure stays visible even when HTTP is 200 or assertions on
  // an error response pass. Assertions and protocol outcomes are separate facts.
  const assertions = protocolAssertions(args.expect, executed);
  if (timedOut && executed.outcome === 'cancelled') executed.outcome = 'timeout';
  const observation = safeObservation(executed, assertions, target.secrets);
  if (observation.response.error) {
    const code = publicProtocolCode(observation.response.error, 'PROTOCOL_TRANSPORT_ERROR');
    let message = 'The transport ended without a complete result.';
    if (code !== 'PROTOCOL_TRANSPORT_ERROR') {
      try {
        const detail = observation.response.error.message;
        if (typeof detail === 'string') message = detail;
      } catch { /* foreign accessors cannot escape the envelope */ }
    }
    // Never retain the source error: accessors could change after validation.
    observation.response.error = { code, message };
  }
  const clean = runtime.scrub(observation.response, observation.secrets, 'protocolResponse');
  const routing = runtime.scrub({ ...runtime.routingFields, environment:target.environment }, observation.secrets, 'envelope');
  // The envelope shows the same bounded header selection as an HTTP request,
  // plus rate-limit metadata read from the snapshot. The full snapshot was
  // already used by header assertions and stays in private evidence; showing
  // every header here would spend the response budget before the data.
  const headers = object(clean.headers) ? selectUsefulHeaders(clean.headers) : null;
  const rateLimit = object(clean.headers) ? rateLimitBlock(clean.headers, clean.status) : null;
  const result = { v: ENVELOPE_VERSION, id: args.id ?? null, status: clean.status ?? null, ...routing,
    ok: clean.ok === true && (!assertions || assertions.failed === 0), mode: assertions ? 'assert' : 'passthrough',
    assertions: runtime.scrub(assertions, observation.secrets, 'assertions'), data: null, discovery: null, headers,
    contract_delta: null, rate_limit: rateLimit, known:runtime.scrub(known, observation.secrets, 'protocolKnown'),
    protocol: { name: args.protocol, identity, effect: plan.effect, outcome: clean.outcome, complete: clean.complete,
      attempts, sent: clean.sent, received: clean.received, status: clean.protocolStatus ?? null, omissions: clean.omissions ?? [],
      declaration: plan.declaration ?? null },
    evidence: null, ...(clean.error ? { error: clean.error } : {}) };
  let evidence;
  try {
    evidence = runtime.writeEvidence(runtime.scrub({ v: 1, identity, request: { graphql: args.graphql, rpc: args.rpc, grpc: args.grpc, websocket: args.websocket },
      response: observation.response, assertions }, observation.secrets, 'protocolEvidence'));
    result.evidence = evidence.id;
  } catch (error) {
    result.evidence_error = { code: publicProtocolCode(error, 'PROTOCOL_EVIDENCE_FAILED'), message: 'The evidence file could not be written.' };
  }
  try {
    if (runtime.contextEnabled === false || args.capture_context === false) {
      result.context_capture = { state: 'disabled', reason: runtime.contextEnabled === false ? 'API_CONTEXT_OFF' : 'request-opt-out' };
    } else {
      const migration = stacksMigrationCapture(runtime.root);
      if (migration) result.context_capture = migration;
      else {
        const evidencePath = evidence ? relative(runtime.root, evidence.path) : null;
        const refs = evidencePath && evidencePath !== '..' && !evidencePath.startsWith(`..${sep}`) ? [{ path: evidencePath }] : [];
        const omissions = [...(clean.omissions ?? []), 'Only bounded request and response structure is committed; payload values remain in private evidence.'];
        if (!refs.length) omissions.push('No project-local evidence reference was available.');
        result.context_capture = captureOperationContext(runtime.root, { identity, source: { tool: 'api_request' }, basis: 'observed',
          outcome: clean.outcome, complete: clean.complete, sent: clean.sent, received: clean.received, attempts,
          request: runtime.scrub(args.graphql?.variables ?? args.rpc?.params ?? args.grpc?.body ?? args.grpc?.messages ?? args.websocket?.send ?? null, observation.secrets),
          response: clean.body, assertions, evidence: refs, omissions, declaration: plan.declaration }, { internal: true });
      }
    }
  } catch (error) {
    result.context_capture = { state: 'failed', code: publicProtocolCode(error, 'CONTEXT_CAPTURE_FAILED'), message: 'The request completed, but its context could not be recorded.' };
  }
  const presentation = args.reveal_secrets === true ? { body: clean.body, assertions: result.assertions }
    : sanitizeResponsePresentation(clean.body, result.assertions);
  // A failed check's value has been whole through the scrub and the scan for
  // returned secrets, like the body it repeats; it is shortened only now. The
  // evidence record does the same before it is written.
  result.assertions = shortenActuals(presentation.assertions);
  let originalData = null;
  // As for HTTP: fields beside passing assertions still returns that
  // projection, and mode stays "assert". Without fields a pass omits data.
  const fieldsGiven = Array.isArray(args.fields) && args.fields.length > 0;
  const passedWithFields = Boolean(assertions) && !assertions.failed && clean.ok && fieldsGiven;
  if (!assertions || assertions.failed || !clean.ok || passedWithFields) {
    let data = presentation.body;
    originalData = observation.response.body;
    if (fieldsGiven && data && typeof data === 'object') {
      const project = item => item && typeof item === 'object' ? Object.fromEntries(args.fields.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]])) : item;
      data = Array.isArray(data) ? data.map(project) : project(data);
      originalData = Array.isArray(originalData) ? originalData.map(project) : project(originalData);
      if (!passedWithFields) result.mode = 'projection';
    }
    // The same measure as fitPresentation: saved notes do not take the data's room.
    const allowance = Math.max(0, runtime.budget * 4 - presentedBytes(result));
    if (Buffer.byteLength(JSON.stringify(data)) <= allowance) result.data = data;
    else if (passedWithFields) result.discovery = { shape: contextShape(clean.body), truncated: true, reason: 'response-budget' };
    else { result.mode = 'summary'; result.discovery = { shape: contextShape(clean.body), truncated: true, reason: 'response-budget' }; }
  }
  // Saved capture keeps the actual resolved public scope. Presentation must
  // still scrub configured labels that happen to equal credential values;
  // provider payloads were scrubbed separately and must not be scrubbed twice.
  result.protocol.identity = runtime.scrub(identity, observation.secrets, 'protocolIdentity');
  if (result.context_capture?.identity)
    result.context_capture.identity = runtime.scrub(result.context_capture.identity, observation.secrets, 'protocolIdentity');
  const maskKey = key => presentation.maskKey?.(runtime.scrub(key, observation.secrets)) ?? runtime.scrub(key, observation.secrets);
  const dataSecretReceipt = dataSecretsTracker(originalData, result.data, maskKey);
  setDataSecrets(result, dataSecretReceipt);
  fitPresentation(result, runtime.budget, operationId(identity), dataSecretReceipt);
  setDataSecrets(result, dataSecretReceipt);
  // The one cut of stored over-long notes, on the scrubbed known.
  cutDeliveredNotes(result);
  return args._withBody ? { result, body: clean.body } : result;
}
