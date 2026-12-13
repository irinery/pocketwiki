import { isDeepStrictEqual as same } from 'node:util';
import { proposedPreview } from '../Harness/diagnostics/structured-log-proposal.mjs';
import { DiagnosticsProjection } from '../../src/harness/diagnostics/projection.mjs';
import { previewBytes, previewSHA256 } from '../../src/harness/diagnostics/service.mjs';

// Compare the private host's observations to independent client expectations.
// Never reflect a rejected payload, a cursor or IDs into a published summary.
export function validateDiagnosticsObservations(input, kernelSHA) {
  try {
    const { environment_id, principal_id, pages, batch } = input;
    const { snapshot_id, next_cursor } = pages[0];
    const { committed_at_ms, event_id } = batch.events[0];
    const scope = { environment_id, principal_id };
    if (typeof kernelSHA !== 'string' || !/^[a-f0-9]{40}$/.test(kernelSHA) ||
        !Number.isSafeInteger(committed_at_ms) || committed_at_ms < 1 ||
        new Set([environment_id, principal_id, snapshot_id, event_id]).size !== 4) throw new Error();
    const bridge = { component_id: 'bridge', state: 'unavailable', code: 'AUTH_INVALID' };
    const ready = { component_id: 'runtime', state: 'ready', code: 'OK' };
    const degraded = { component_id: 'runtime', state: 'degraded', code: 'DEGRADED' };
    const preview = { protocol_major: 1, protocol_minor: 0, build_ref: kernelSHA,
      components: [bridge, ready], correlation_ids: [] };
    const bytes = previewBytes(preview);
    const export_hash = previewSHA256(preview);
    const boundary = { snapshot_id, revision: 1, as_of_seq: 2 };
    const observed = { bridge_status: 401, capability_status: 200, legacy_status: 200,
      major_error: 'ERR_INCOMPATIBLE', duplicate: true, file_count: 1, receipt_state: 'succeeded',
      export_hash, export_size: bytes.length };
    if (!same(input, { ...scope, ...observed, preview, export_bytes: bytes.toString('base64'),
      pages: [{ ...boundary, next_cursor, components: [bridge] }, { ...boundary, components: [ready] }],
      batch: { after_seq: 2, scanned_seq: 3, events: [{ environment_id, event_id, committed_at_ms,
        entity_type: 'ComponentHealth', entity_key: '"runtime"', seq: 3, value: degraded }] } })) throw new Error();

    const client = new DiagnosticsProjection(scope);
    client.begin(pages[0], scope);
    client.applyBatch(batch, scope);
    client.applyBatch(batch, scope);
    if (!same(client.read(scope), { revision: 0, seq: 0, components: [] })) throw new Error();
    client.append(pages[1], next_cursor, scope);
    client.applyBatch(batch, scope);
    const replay = client.read(scope);
    if (!same(replay, { revision: 1, seq: 3, components: [bridge, degraded] })) throw new Error();
    // Exercise the proposal offline against the committed ledger event. It is
    // deliberately separate from the v1 export, receipt and published evidence.
    const candidate = proposedPreview({ ...preview, components: replay.components }, batch.events, environment_id, 1024);
    if (candidate.truncated || !same(candidate.report.logs, [degraded]) ||
        candidate.size !== previewBytes(candidate.report).length) throw new Error();
    return { ...observed, pages: pages.length, replay };
  } catch {
    throw new Error('observações privadas de diagnóstico inválidas');
  }
}

// The host emits one compact JSON object followed by LF. Check the bytes
// before validation so duplicate members cannot disappear during parsing.
export function decodeDiagnosticsProof(bytes) {
  try {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 16_384) throw new Error();
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!bytes.equals(Buffer.from(JSON.stringify(value) + '\n'))) throw new Error();
    return value;
  } catch {
    throw new Error('observações privadas de diagnóstico inválidas');
  }
}
