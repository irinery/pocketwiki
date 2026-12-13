import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { inspect } from 'node:util';
import { DEFAULT_FIXTURE_SEED, fixtureUUID } from '../Harness/runtime/fixture-identities.mjs';
import { decodeDiagnosticsProof, validateDiagnosticsObservations } from './diagnostics-proof.mjs';

const kernelSHA = 'a'.repeat(40);
const fixtureID = label => fixtureUUID(DEFAULT_FIXTURE_SEED, `diagnostics-proof-${label}`);
const rejection = 'observações privadas de diagnóstico inválidas';

function exportFields(preview) {
  const bytes = Buffer.from(JSON.stringify(preview), 'utf8');
  return {
    export_bytes: bytes.toString('base64'),
    export_hash: createHash('sha256').update(bytes).digest('hex'),
    export_size: bytes.length
  };
}

function fixture() {
  const bridge = { component_id: 'bridge', state: 'unavailable', code: 'AUTH_INVALID' };
  const runtime = { component_id: 'runtime', state: 'ready', code: 'OK' };
  const preview = { protocol_major: 1, protocol_minor: 0, build_ref: kernelSHA, components: [bridge, runtime], correlation_ids: [] };
  const environment_id = fixtureID('environment');
  const boundary = { snapshot_id: fixtureID('snapshot'), revision: 1, as_of_seq: 2 };
  return {
    environment_id,
    principal_id: fixtureID('principal'),
    bridge_status: 401,
    capability_status: 200,
    legacy_status: 200,
    major_error: 'ERR_INCOMPATIBLE',
    duplicate: true,
    file_count: 1,
    receipt_state: 'succeeded',
    preview,
    ...exportFields(preview),
    pages: [
      { ...boundary, next_cursor: fixtureID('first-cursor'), components: [{ ...bridge }] },
      { ...boundary, components: [{ ...runtime }] }
    ],
    batch: { after_seq: 2, scanned_seq: 3, events: [{
      environment_id, event_id: fixtureID('event'), committed_at_ms: 1_800_000_000_001,
      entity_type: 'ComponentHealth', entity_key: '"runtime"', seq: 3,
      value: { component_id: 'runtime', state: 'degraded', code: 'DEGRADED' }
    }] }
  };
}

test('confirma o export independente e resume o replay sem publicar IDs ou cursor', () => {
  const input = fixture();
  const original = structuredClone(input);
  const result = validateDiagnosticsObservations(input, kernelSHA);
  assert.deepEqual(result, {
    bridge_status: 401,
    capability_status: 200,
    legacy_status: 200,
    major_error: 'ERR_INCOMPATIBLE',
    duplicate: true,
    file_count: 1,
    receipt_state: 'succeeded',
    export_hash: original.export_hash,
    export_size: original.export_size,
    pages: 2,
    replay: { revision: 1, seq: 3, components: [
      { component_id: 'bridge', state: 'unavailable', code: 'AUTH_INVALID' },
      { component_id: 'runtime', state: 'degraded', code: 'DEGRADED' }
    ] }
  });
  assert.deepEqual(input, original);
});

test('recusa adulteração em respostas, export, snapshot e evento', async t => {
  const mutations = [
    ['bridge falsamente autenticada', input => { input.bridge_status = 200; }],
    ['legado indisponível', input => { input.legacy_status = 503; }],
    ['replay gera outro arquivo', input => { input.file_count = 2; }],
    ['receipt pendente', input => { input.receipt_state = 'pending'; }],
    ['bytes alterados', input => { input.export_bytes = Buffer.from('{}').toString('base64'); }],
    ['digest alterado', input => { input.export_hash = 'f'.repeat(64); }],
    ['preview alterado com bytes, digest e tamanho recalculados', input => {
      input.preview.components[1] = { component_id: 'runtime', state: 'degraded', code: 'DEGRADED' };
      Object.assign(input, exportFields(input.preview));
    }],
    ['boundary diferente entre páginas', input => { input.pages[1].as_of_seq = 3; }],
    ['cursor incompatível com o projector', input => { input.pages[0].next_cursor = 'cursor com espaço'; }],
    ['evento de outro ambiente', input => { input.batch.events[0].environment_id = fixtureID('other-environment'); }],
    ['ID de evento reutilizado', input => { input.batch.events[0].event_id = input.pages[0].snapshot_id; }],
    ['evento ausente', input => { input.batch.events = []; }]
  ];
  for (const [name, mutate] of mutations) {
    await t.test(name, () => {
      const input = fixture();
      mutate(input);
      assert.throws(() => validateDiagnosticsObservations(input, kernelSHA), { message: rejection });
    });
  }
  assert.throws(() => validateDiagnosticsObservations(fixture(), 'b'.repeat(40)), { message: rejection });
});

test('erros não ecoam dados rejeitados nem a exceção de origem', () => {
  const input = fixture();
  const canary = 'Bearer api-key-da-fixture /Users/fixture/privado challenge-fixture';
  const cursor = input.pages[0].next_cursor;
  const leaked = { ...input, raw_log: canary };
  const throwing = { ...input, get pages() { throw new Error(canary); } };
  for (const rejected of [leaked, throwing]) {
    assert.throws(() => validateDiagnosticsObservations(rejected, kernelSHA), error => {
      assert.equal(error.message, rejection);
      assert.equal(error.cause, undefined);
      const rendered = inspect(error, { showHidden: true });
      for (const value of [canary, cursor, input.environment_id, input.principal_id,
        input.pages[0].snapshot_id, input.batch.events[0].event_id, input.export_bytes]) {
        assert.equal(rendered.includes(value), false);
      }
      return true;
    });
  }
});

test('recusa chaves duplicadas, bytes extras e UTF-8 inválido sem ecoar a entrada', () => {
  const input = fixture();
  const raw = JSON.stringify(input) + '\n';
  assert.deepEqual(decodeDiagnosticsProof(Buffer.from(raw)), input);
  for (const bytes of [
    Buffer.from(raw.replace('{', '{"export_bytes":"segredo",')), Buffer.from(raw + '{}'),
    Buffer.from(raw.replace('401', '401.0')), Buffer.from('\uFEFF' + raw),
    Buffer.from([0xff]), Buffer.alloc(16_385)
  ]) assert.throws(() => decodeDiagnosticsProof(bytes), { message: rejection });
});

test('unsupported logs never reach the preview, stored record or child streams', () => {
  const script = fileURLToPath(new URL('../Harness/diagnostics/redaction-worker.mjs', import.meta.url));
  for (const sha of [kernelSHA, 'invalid']) {
    const result = spawnSync(process.execPath, [script, sha], {
      encoding:'utf8', timeout:5000, maxBuffer:1024, env:{}
    });
    assert.equal(result.status, sha === kernelSHA ? 0 : 1);
    // Avoid echoing a rejected frame into the test log.
    assert.ok(result.stderr === '');
    assert.ok(result.stdout === (sha === kernelSHA ? fixture().export_hash + '\n' : ''));
  }
});
