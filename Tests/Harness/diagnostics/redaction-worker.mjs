// Only a digest may leave this child. An optional event and an over-budget
// synthetic log cannot extend DiagnosticReport v1, even on an opt-in request.
import { DiagnosticsService, previewBytes, previewSHA256 } from '../../../src/harness/diagnostics/service.mjs';

async function check(buildRef) {
  const environment_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const identity = { principal_id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', environment_id, scopes:['read'] };
  const canaries = ['synthetic-token', 'synthetic-challenge', 'synthetic-prompt', '/Users/synthetic/private'];
  const log = canaries.join(' ').repeat(64);
  const max_bytes = 1024;
  const clean = { protocol_major:1, protocol_minor:0, build_ref:buildRef, components:[
    { component_id:'bridge', state:'unavailable', code:'AUTH_INVALID' },
    { component_id:'runtime', state:'ready', code:'OK' }
  ], correlation_ids:[] };
  const expected = previewBytes(clean);
  let saved = 0;
  const service = new DiagnosticsService({
    buildRef,
    authorize:async (actor, env, run, scope) => actor.principal_id === identity.principal_id &&
      env === environment_id && run === undefined && scope === 'read',
    probe:async () => ({
      components:clean.components.map(entry => ({ ...entry, log })),
      correlation_ids:[], logs:[log], events:[{ type:'unknown-optional', required:false, value:log }]
    }),
    reports:{ async save(record) {
      if (!record.truncated || !previewBytes(record.report).equals(expected) ||
          canaries.some(value => JSON.stringify(record).includes(value))) throw new Error();
      saved++;
    } }
  });
  const result = await service.snapshot(identity, { environment_id, include_logs:true, max_bytes });
  if (Buffer.byteLength(log) <= max_bytes || expected.length > max_bytes || saved !== 1 ||
      !result.truncated || !previewBytes(result.report).equals(expected)) throw new Error();
  return previewSHA256(result.report);
}

try {
  if (process.argv.length !== 3) throw new Error();
  process.stdout.write(await check(process.argv[2]) + '\n');
} catch {
  process.exitCode = 1;
}
