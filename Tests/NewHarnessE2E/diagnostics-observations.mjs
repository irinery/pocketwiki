import { createHash } from 'node:crypto';
import { previewBytes } from '../../src/harness/diagnostics/service.mjs';

const rejection = 'observações de diagnóstico inválidas';
const sha1 = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const previewLimit = 1024;

// Walk only the known schema. Unrecognized properties, accessors, sparse
// arrays, and values with a non-JSON prototype are rejected.
function exactObservation(value, expected) {
  if (typeof expected !== 'object') return Object.is(value, expected);
  if (!value || typeof value !== 'object' || Array.isArray(value) !== Array.isArray(expected) ||
      Object.getPrototypeOf(value) !== Object.getPrototypeOf(expected)) return false;
  const keys = Reflect.ownKeys(expected);
  return Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') &&
      descriptor.enumerable === Object.prototype.propertyIsEnumerable.call(expected, key) &&
      exactObservation(descriptor.value, expected[key]);
  });
}

// This verifies the sanitized summary of the private probe. The producer
// must verify the named test results before claiming these observations.
export function validateDiagnosticsObservations(observations, pins) {
  try {
    const kernelSHA = Object.getOwnPropertyDescriptor(pins, 'kernelSHA')?.value;
    const binarySHA256 = Object.getOwnPropertyDescriptor(pins, 'binarySHA256')?.value;
    const immutableExecutable = Object.getOwnPropertyDescriptor(pins, 'immutableExecutable')?.value;
    if (typeof kernelSHA !== 'string' || !sha1.test(kernelSHA) ||
        typeof binarySHA256 !== 'string' || !sha256.test(binarySHA256) ||
        typeof immutableExecutable !== 'boolean' || !exactObservation(pins, { kernelSHA, binarySHA256, immutableExecutable })) throw new Error();

    // Match the known redacted fixture used by the real JS worker and the
    // pre-mutation host preview. Encode with the same preview serializer.
    const bridge = { component_id: 'bridge', state: 'unavailable', code: 'AUTH_INVALID' };
    const ready = { component_id: 'runtime', state: 'ready', code: 'OK' };
    const degraded = { component_id: 'runtime', state: 'degraded', code: 'DEGRADED' };
    const bytes = previewBytes({
      protocol_major: 1, protocol_minor: 0, build_ref: kernelSHA,
      components: [bridge, ready], correlation_ids: [],
    });
    if (bytes.length === 0 || bytes.length > previewLimit) throw new Error();
    const expected = {
      bridge_status: 401,
      capability_status: 200,
      legacy_status: 200,
      major_error: 'ERR_INCOMPATIBLE',
      duplicate: true,
      file_count: 1,
      receipt_state: 'succeeded',
      export_hash: createHash('sha256').update(bytes).digest('hex'),
      export_size: bytes.length,
      pages: 2,
      replay: { revision: 1, seq: 3, components: [bridge, degraded] },
      unsupported_logs_excluded: true,
      requested_logs_marked_truncated: true,
      binary_sha256: binarySHA256,
      guarded_export: true,
      recovered_export_after_restart: true,
      export_expiry_boundary_checked: true,
      byte_limit: true,
      bridge_bootstrap: {
        authorized_status: 200, rejected_status: 401, unsafe_environment_denied: true,
        pin_mismatch_denied: true, child_exit_no_tcp: true, immutable_executable: immutableExecutable,
      },
      negotiation: { incompatible_status: 426, legacy_before: 200, legacy_after: 200, ledger_unchanged: true },
      client_preview: {
        independent_approval: true, exact_bytes: true, report_count: 2, export_count: 1, revoked_approval_denied: true,
      },
      export_command: { accepted: 202, duplicate: 200, receipt_and_result: true, effects: 1, rejected_revision: 409, foreign_denied: true, revoked_denied: true },
      snapshot_query: { private_http: true, saved_preview: true, unauthorized_run: 403, client_cache_preserved: true, environment_after_denial: 200, null_run: 400, revoked_during_request: true },
      r1_stream: { authenticated_sse: true, watcher_before_mutation: true, replay_deduplicated: true, revoked_stream_closed: true },
      v1_isolation: { max_bytes:1024, oversized_body:true, filtered_event:true, child_output_private:true,
        saved_reports:2, truncated_on_request:true, exact_file:true, effects:1 },
      r1_inventory: { boundary:101, pages:[100,1], final_seq:103, revision:4, applied:1, fresh_equal:true,
        preview_count:100, truncated:true, foreign_cursor_denied:true, revoked_cache_discarded:true },
      r1_client: { pages: 2, boundary: 2, scanned: 4, applied: 1, foreign_cursor_denied: true, revoked: true },
    };
    if (!exactObservation(observations, expected)) throw new Error();
  } catch {
    throw new Error(rejection);
  }
}
