import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { inspect } from 'node:util';
import { validateDiagnosticsObservations } from './diagnostics-observations.mjs';

const kernelSHA = '28869cd00e23437d835069da0248efd92f4ad94b';
const binarySHA256 = '2984245aefc3da494f3e6951a051bf60df4158b5d7ea0c7ebe81234ad5359ada';
const pins = { kernelSHA, binarySHA256, immutableExecutable: true };
const rejection = { message: 'observações de diagnóstico inválidas' };

function fixture({ kernelSHA, binarySHA256, immutableExecutable } = pins) {
  const bytes = Buffer.from(
    `{"protocol_major":1,"protocol_minor":0,"build_ref":"${kernelSHA}","components":[{"component_id":"bridge","state":"unavailable","code":"AUTH_INVALID"},{"component_id":"runtime","state":"ready","code":"OK"}],"correlation_ids":[]}`,
  );
  return {
    bridge_status: 401, capability_status: 200, legacy_status: 200, major_error: 'ERR_INCOMPATIBLE',
    duplicate: true, file_count: 1, receipt_state: 'succeeded',
    export_hash: createHash('sha256').update(bytes).digest('hex'), export_size: bytes.length,
    pages: 2,
    replay: {
      revision: 1, seq: 3, components: [
        { component_id: 'bridge', state: 'unavailable', code: 'AUTH_INVALID' },
        { component_id: 'runtime', state: 'degraded', code: 'DEGRADED' },
      ],
    },
    unsupported_logs_excluded: true, requested_logs_marked_truncated: true, binary_sha256: binarySHA256,
    guarded_export: true, recovered_export_after_restart: true, export_expiry_boundary_checked: true, byte_limit: true,
    bridge_bootstrap: { authorized_status: 200, rejected_status: 401, unsafe_environment_denied: true, pin_mismatch_denied: true,
      child_exit_no_tcp: true, immutable_executable: immutableExecutable },
    negotiation: { incompatible_status: 426, legacy_before: 200, legacy_after: 200, ledger_unchanged: true },
    client_preview: { independent_approval: true, exact_bytes: true, report_count: 2, export_count: 1, revoked_approval_denied: true },
    export_command: { accepted: 202, duplicate: 200, receipt_and_result: true, effects: 1, rejected_revision: 409, foreign_denied: true, revoked_denied: true },
    snapshot_query: { private_http: true, saved_preview: true, unauthorized_run: 403, null_run: 400, revoked_during_request: true },
    r1_stream: { authenticated_sse: true, watcher_before_mutation: true, replay_deduplicated: true, revoked_stream_closed: true },
    v1_isolation: { max_bytes:1024, oversized_body:true, filtered_event:true, child_output_private:true,
      saved_reports:2, truncated_on_request:true, exact_file:true, effects:1 },
    r1_inventory: { boundary:101, pages:[100,1], final_seq:103, revision:4, applied:1, fresh_equal:true,
      preview_count:100, truncated:true, foreign_cursor_denied:true, revoked_cache_discarded:true },
    r1_client: { pages: 2, boundary: 2, scanned: 4, applied: 1, foreign_cursor_denied: true, revoked: true },
  };
}

test('valida o resumo privado com o hash e tamanho exatos da prévia redigida', () => {
  const observations = fixture();
  assert.equal(observations.export_size, 255);
  assert.equal(observations.export_hash, '537ebc5e32b62394d0b70dc10da96a7480b06157a8bc2823149e8800f88bb0e2');
  const original = structuredClone(observations);
  assert.equal(validateDiagnosticsObservations(observations, pins), undefined);
  assert.deepEqual(observations, original);

  const local = { ...pins, kernelSHA: 'a'.repeat(40), immutableExecutable: false };
  assert.equal(validateDiagnosticsObservations(fixture(local), local), undefined);
  assert.throws(() => validateDiagnosticsObservations(fixture(local), { ...local, immutableExecutable: true }), rejection);
  assert.throws(() => validateDiagnosticsObservations(fixture(), { ...pins, immutableExecutable: false }), rejection);
  assert.throws(() => validateDiagnosticsObservations(fixture(), { ...pins, kernelSHA: 'b'.repeat(40) }), rejection);
  assert.throws(() => validateDiagnosticsObservations(fixture(), { ...pins, binarySHA256: 'c'.repeat(64) }), rejection);
});

test('fecha todas as garantias dos casos 01-01 a 01-05', () => {
  function visit(value, path = []) {
    for (const [key, original] of Object.entries(value)) {
      if (typeof original === 'object') {
        visit(original, [...path, key]);
      } else {
        const alternate = typeof original === 'boolean' ? !original
          : typeof original === 'number' ? original + 1
          : 'valor adulterado';
        const observations = fixture();
        const owner = path.reduce((item, segment) => item[segment], observations);
        owner[key] = alternate;
        assert.throws(() => validateDiagnosticsObservations(observations, pins), rejection, [...path, key].join('.'));
        delete owner[key];
        assert.throws(() => validateDiagnosticsObservations(observations, pins), rejection, [...path, key].join('.'));
      }
    }
  }
  visit(fixture());
});

test('recusa promoção, dados extras, formas incompletas e propriedades não JSON sem eco', () => {
  const canary = 'synthetic-private-value';
  let accessed = false;
  const accessor = fixture();
  Object.defineProperty(accessor.replay, 'seq', {
    get() { accessed = true; throw new Error(canary); },
  });
  const hidden = fixture();
  Object.defineProperty(hidden.bridge_bootstrap, 'extra', { value: canary });
  const symbol = fixture();
  symbol.snapshot_query[Symbol(canary)] = true;
  const sparse = fixture();
  delete sparse.replay.components[1];
  const arrayLike = fixture();
  arrayLike.replay.components = Object.create(Array.prototype, Object.getOwnPropertyDescriptors(arrayLike.replay.components));
  const historical = fixture();
  delete historical.export_expiry_boundary_checked;
  delete historical.bridge_bootstrap.immutable_executable;

  for (const observations of [
    null, [], 'unknown', accessor, hidden, symbol, sparse, arrayLike, historical,
    {...fixture(), gate_passed:true},
    {...fixture(), preview:canary},
    {...fixture(), client_preview:{...fixture().client_preview, output:canary}},
    {...fixture(), replay:{...fixture().replay, components:[...fixture().replay.components, canary]}},
  ]) {
    assert.throws(() => validateDiagnosticsObservations(observations, pins), error => {
      assert.equal(error.message, rejection.message);
      assert.equal(error.cause, undefined);
      assert.equal(inspect(error, { showHidden: true }).includes(canary), false);
      return true;
    });
  }
  assert.equal(accessed, false);
  for (const options of [
    null, {}, {kernelSHA, binarySHA256}, {...pins, kernelSHA:kernelSHA.toUpperCase()},
    {...pins, binarySHA256:'a'.repeat(63)}, {...pins, immutableExecutable:'true'}, {...pins, extra:canary},
  ]) assert.throws(() => validateDiagnosticsObservations(fixture(), options), rejection);
});
