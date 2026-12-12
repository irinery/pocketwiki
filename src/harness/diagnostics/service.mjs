import { createHash, randomUUID } from 'node:crypto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MIN_REPORT_BYTES = 1024;
const MAX_REPORT_BYTES = 1_048_576;
const MAX_ITEMS = 100;
const SNAPSHOT_TIMEOUT_MS = 5000;
const COMPONENTS = new Set(['runtime', 'store', 'bridge', 'middlewareauth']);
const STATUS_CODES = new Map([
  ['ready', new Set(['OK'])],
  ['degraded', new Set(['DEGRADED', 'TIMEOUT'])],
  ['unavailable', new Set(['UNAVAILABLE', 'TIMEOUT', 'AUTH_INVALID'])],
  ['incompatible', new Set(['INCOMPATIBLE'])]
]);
const RETRYABLE = new Set(['ERR_TIMEOUT', 'ERR_UNAVAILABLE', 'ERR_COMPONENT_UNAVAILABLE']);
const AUTH_DENIAL = new Set(['ERR_FORBIDDEN', 'ERR_SCOPE', 'ERR_EXPIRED']);
const SNAPSHOT_FIELDS = ['environment_id', 'run_id', 'include_logs', 'max_bytes'];
const EXPORT_FIELDS = ['report_id', 'approval_preview_sha256'];

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const failure = code => Object.assign(new Error(code), { code, correlation_id:randomUUID(), retryable:RETRYABLE.has(code) });
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
const digest = value => createHash('sha256').update(value).digest('hex');

function plainObject(value) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function field(object, name, invalidCode) {
  const property = Object.getOwnPropertyDescriptor(object, name);
  if (property && !Object.hasOwn(property, 'value')) throw failure(invalidCode);
  return property?.value;
}

function requestFields(input, allowed) {
  try {
    if (!plainObject(input) || Reflect.ownKeys(input).some(key => !allowed.includes(key))) throw failure('ERR_INVALID');
    return Object.fromEntries(allowed.filter(key => Object.hasOwn(input, key))
      .map(key => [key, field(input, key, 'ERR_INVALID')]));
  } catch { throw failure('ERR_INVALID'); }
}

function snapshotIdentity(identity, environmentId) {
  let copy;
  try {
    if (!plainObject(identity) || !matches(UUID, field(identity, 'principal_id', 'ERR_FORBIDDEN')) ||
        field(identity, 'environment_id', 'ERR_FORBIDDEN') !== environmentId ||
        !Array.isArray(field(identity, 'scopes', 'ERR_FORBIDDEN'))) throw failure('ERR_FORBIDDEN');
    copy = structuredClone(identity);
  }
  catch { throw failure('ERR_FORBIDDEN'); }
  if (!plainObject(copy) || !matches(UUID, copy.principal_id) || copy.environment_id !== environmentId ||
      !Array.isArray(copy.scopes) || !copy.scopes.includes('read')) throw failure('ERR_FORBIDDEN');
  return copy;
}

function snapshotDeadline(now) {
  const end = now() + SNAPSHOT_TIMEOUT_MS;
  const controller = new AbortController();
  const { signal } = controller;
  let timer;
  const expires = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = failure('ERR_TIMEOUT');
      reject(error);
      controller.abort(error);
    }, SNAPSHOT_TIMEOUT_MS);
  });
  function check() {
    if (signal.aborted || now() >= end) {
      const error = failure('ERR_TIMEOUT');
      controller.abort(error);
      throw error;
    }
  }
  return {
    async wait(start, fallback, acceptedCodes = []) {
      check();
      try {
        const value = await Promise.race([start(signal), expires]);
        check();
        return value;
      } catch (cause) {
        check();
        let code, name;
        try { ({ code, name } = cause ?? {}); }
        catch { throw failure(fallback); }
        if (code === 'ERR_TIMEOUT' || name === 'TimeoutError') throw failure('ERR_TIMEOUT');
        if (AUTH_DENIAL.has(code)) throw failure('ERR_FORBIDDEN');
        throw failure(acceptedCodes.includes(code) ? code : fallback);
      }
    },
    close() { clearTimeout(timer); }
  };
}

function safeReport(source, { major, minor, buildRef }, { max_bytes, include_logs }) {
  const invalid = 'ERR_COMPONENT_UNAVAILABLE';
  let entries, ids;
  if (plainObject(source)) {
    entries = field(source, 'components', invalid);
    ids = field(source, 'correlation_ids', invalid);
  }
  if (!Array.isArray(entries) || !Array.isArray(ids)) throw failure(invalid);
  const report = { protocol_major:major, protocol_minor:minor, build_ref:buildRef, components:[], correlation_ids:[] };
  let used = jsonBytes(report);
  let truncated = include_logs || entries.length > MAX_ITEMS || ids.length > MAX_ITEMS;
  let componentOverflow = false;
  const seen = new Set();
  for (let index = 0; index < Math.min(entries.length, MAX_ITEMS); index++) {
    const entry = field(entries, index, invalid);
    if (!plainObject(entry)) throw failure(invalid);
    const component_id = field(entry, 'component_id', invalid);
    const state = field(entry, 'state', invalid);
    const code = field(entry, 'code', invalid);
    const last_event_seq = field(entry, 'last_event_seq', invalid);
    const known = COMPONENTS.has(component_id) || (typeof component_id === 'string' && component_id.length === 46 &&
      component_id.startsWith('component-') && matches(UUID, component_id.slice(10)));
    if (!known || seen.has(component_id) || !STATUS_CODES.get(state)?.has(code) ||
        (last_event_seq !== undefined && !integer(last_event_seq))) throw failure(invalid);
    seen.add(component_id);
    const component = { component_id, state, code, ...(last_event_seq === undefined ? {} : { last_event_seq }) };
    const added = jsonBytes(component) + Number(report.components.length > 0);
    if (componentOverflow || used + added > max_bytes) {
      componentOverflow = true;
      truncated = true;
    } else {
      report.components.push(component);
      used += added;
    }
  }
  let correlationOverflow = componentOverflow;
  for (let index = 0; index < Math.min(ids.length, MAX_ITEMS); index++) {
    const id = field(ids, index, invalid);
    if (!matches(UUID, id)) throw failure(invalid);
    const added = id.length + 2 + Number(report.correlation_ids.length > 0);
    if (correlationOverflow || used + added > max_bytes) {
      correlationOverflow = true;
      truncated = true;
    } else {
      report.correlation_ids.push(id);
      used += added;
    }
  }
  return { report, truncated };
}

/** Domain facade. The host owns authentication and report storage. Its ports
 * must observe cancellation; save must coordinate its own durable commit. */
export class DiagnosticsService {
  constructor({ authorize, probe, reports, exportCommand, buildRef, protocolMajor = 1,
    protocolMinor = 0, now = () => performance.now() } = {}) {
    this.authorize = authorize;
    this.probe = probe;
    this.reports = reports;
    this.exportCommand = exportCommand;
    this.buildRef = buildRef;
    this.major = protocolMajor;
    this.minor = protocolMinor;
    this.now = now;
  }

  async snapshot(identity, input, negotiatedMajor = 1) {
    const request = requestFields(input, SNAPSHOT_FIELDS);
    const { environment_id, run_id, include_logs, max_bytes } = request;
    if (!matches(UUID, environment_id) || (run_id !== undefined && !matches(UUID, run_id)) ||
        typeof include_logs !== 'boolean' || !integer(negotiatedMajor) || !Number.isSafeInteger(max_bytes)) throw failure('ERR_INVALID');
    if (max_bytes < MIN_REPORT_BYTES || max_bytes > MAX_REPORT_BYTES) throw failure('ERR_REPORT_LIMIT');

    const { authorize, probe, reports, buildRef, major, minor, now } = this;
    if (!matches(SHA1, buildRef) || !integer(major) || !integer(minor) || typeof now !== 'function') throw failure('ERR_UNAVAILABLE');
    if (negotiatedMajor !== major) throw failure('ERR_INCOMPATIBLE');
    const save = reports?.save;
    if (typeof authorize !== 'function' || typeof probe !== 'function' || typeof save !== 'function') throw failure('ERR_UNAVAILABLE');
    const auth = snapshotIdentity(identity, environment_id);
    const boundIdentity = Object.freeze({ principal_id:auth.principal_id, environment_id });
    const deadline = snapshotDeadline(now);
    const requireAccess = async () => {
      const allowed = await deadline.wait(signal =>
        authorize.call(this, structuredClone(auth), environment_id, run_id, 'read', { signal }), 'ERR_UNAVAILABLE');
      if (allowed !== true) throw failure('ERR_FORBIDDEN');
    };

    try {
      await requireAccess();
      const source = await deadline.wait(signal => probe.call(this, { environment_id, run_id, signal }),
        'ERR_COMPONENT_UNAVAILABLE', ['ERR_UNAVAILABLE', 'ERR_INCOMPATIBLE']);

      let result;
      try { result = safeReport(source, { major, minor, buildRef }, request); }
      catch { throw failure('ERR_COMPONENT_UNAVAILABLE'); }
      const { report, truncated } = result;
      const report_id = randomUUID();
      const savedReport = structuredClone(report);
      for (const component of savedReport.components) Object.freeze(component);
      Object.freeze(savedReport.components);
      Object.freeze(savedReport.correlation_ids);
      const record = Object.freeze({ identity:boundIdentity, environment_id, run_id, report_id,
        report:Object.freeze(savedReport), truncated });
      await requireAccess();
      const stored = await deadline.wait(signal => save.call(reports, record, { signal }), 'ERR_UNAVAILABLE');
      if (stored === false) throw failure('ERR_UNAVAILABLE');
      await requireAccess();
      return { report_id, report, truncated };
    } finally { deadline.close(); }
  }

  // The export command port owns authorization, approval, CAS and receipt.
  async export(identity, input, command) {
    const request = requestFields(input, EXPORT_FIELDS);
    if (!matches(UUID, request.report_id) || !matches(SHA256, request.approval_preview_sha256)) throw failure('ERR_INVALID');
    if (typeof this.exportCommand !== 'function') throw failure('ERR_UNAVAILABLE');
    return this.exportCommand({ identity, input:request, command });
  }
}

export function previewBytes(report) { return Buffer.from(JSON.stringify(report), 'utf8'); }
export function previewSHA256(report) { return digest(previewBytes(report)); }
