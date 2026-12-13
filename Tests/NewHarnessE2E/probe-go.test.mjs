import assert from 'node:assert/strict';
import test from 'node:test';
import { goFailureCategory, fitsProviderSocket, checkProviderOutput, verifyGoTests, verifyProviderClients } from './probe-go.mjs';
import { aggregateReports } from './gate-aggregator.mjs';

test('provider socket fits the private Darwin path in bytes, including the Go suffix', () => {
  const short = '/private/tmp/pwe2.12345678/nh-abcdef/providers';
  assert.ok(fitsProviderSocket(short));
  assert.equal(fitsProviderSocket(short.replace('nh-', 'nh-test-runtime-')), false);
  const boundary = '/'.padEnd(103 - Buffer.byteLength('/TestMiddlewareProcessThroughHTTPHost4294967295/999/s'), 'a');
  assert.ok(fitsProviderSocket(boundary));
  assert.equal(fitsProviderSocket(boundary + 'a'), false);
  assert.equal(fitsProviderSocket(boundary.slice(0, -1) + 'á'), false);
});

const pkg = 'harness/datastore';
const expected = { [pkg]: ['TestSession', 'TestSession/js', 'TestSession/swift'] };
const event = (Action, Test, Output) => ({ Package: 'github.com/irinery/pocketkernel/' + pkg, Action, Test, Output });
const stream = events => ({ status: 0, stdout: events.map(e => JSON.stringify(e)).join('\n') });
const success = [event('output', 'TestSession/js', 'ok'), event('pass', 'TestSession/js'),
  event('pass', 'TestSession/swift'), event('pass', 'TestSession'), event('pass')];

test('requires the actual package and every named subtest, rejecting skipped, duplicate or truncated results', () => {
  assert.equal(verifyGoTests(stream(success), expected).stdout, 'ok');
  for (const events of [success.slice(1, -1), success.filter(e => !e.Test?.endsWith('swift')),
    [event('skip', 'TestSession/swift'), ...success], [success[1], ...success],
    [{ ...success[1], Package: pkg }, ...success], [...success, event('fail')]]) {
    assert.throws(() => verifyGoTests(stream(events), expected));
  }
  assert.throws(() => verifyGoTests({ status: 0, stdout: 'untrusted' }, expected), /^Error: invalid go test stream$/);
  assert.throws(() => verifyGoTests({ ...stream(success), status: 1 }, expected));
});

test('both provider clients must attest the clean pinned revisions and schema', () => {
  const identity = { pocketwiki_sha: 'a'.repeat(40), pocketkernel_sha: 'b'.repeat(40), schema_sha256: 'c'.repeat(64) };
  const log = ['js', 'swift'].map(language => 'provider rig language=' + language + ' wiki_sha=' + identity.pocketwiki_sha +
    ' wiki_dirty=false kernel_sha=' + identity.pocketkernel_sha + ' kernel_dirty=false schema_sha256=' + identity.schema_sha256).join('\n');
  assert.deepEqual(verifyProviderClients(log, identity), ['js', 'swift']);
  for (const bad of [log.replace('false', 'true'), log.replace('swift', 'js'), log + '\n' + log, log.slice(0, -1)]) {
    assert.throws(() => verifyProviderClients(bad, identity));
  }
});

test('a partial probe cannot be used as an E2 gate report', () => {
  const scenario = 'SERVICE-0003';
  const partial = { version: 1, scenario, status: 'partial', gate_passed: false, identity: {}, observations: {} };
  const matrix = { cases: [{ id: scenario, stage: 2, surfaces: ['service'] }] };
  assert.throws(() => aggregateReports('E2', [partial], matrix), /invalid or missing/);
});

test('provider recovery requires one exact marker and no new adapter calls', async () => {
  const { verifyLostAck } = await import('./probe-go.mjs');
  const line = '    provider_session_middleware_test.go:234: PROVIDER_LOST_ACK_PROOF ' +
    '{"owner_restarted":true,"lost_ack":true,"duplicates":2,"receipts":1,"bindings":1,"provider_events":2,' +
    '"replay_adapter_calls":0,"same_result":true,"old_bearer_denied":true,"foreign_result_denied":true}';
  assert.equal(verifyLostAck(line).duplicates, 2);
  for (const invalid of ['', line + '\n' + line, line.replace('calls":0', 'calls":1'), line.replace('true', 'false'),
    line.replace('bindings":1', 'bindings":2'), line.replace('receipts":1', 'receipts":2,"receipts":1')]) {
    assert.throws(() => verifyLostAck(invalid));
  }
});

test('rejects provider markers from another package or subtest, including ignored tests', () => {
  const name = 'TestProviderSessionWithMiddlewareProcess/WikiOwnerFlow-js';
  const line = '    provider_session_middleware_test.go:1139: provider rig language=js evidence\n';
  checkProviderOutput(pkg, name, line);
  assert.throws(() => checkProviderOutput('harness/providers', name, line));
  assert.throws(() => checkProviderOutput(pkg, name, line.replace('js', 'swift')));
  assert.throws(() => checkProviderOutput(pkg, name, 'untrusted ' + line));
  assert.throws(() => checkProviderOutput(pkg, name, line + line));
  const forged = stream([event('output', 'ignored', line), ...success]);
  assert.throws(() => verifyGoTests(forged, expected, checkProviderOutput), /unexpected provider proof source/);
});

test('job diagnostics only identify expected Go tests, never arbitrary child text', () => {
  const expected = { 'harness/providers': ['TestProvider'] };
  const event = { Action:'fail', Package:'github.com/irinery/pocketkernel/harness/providers',
    Test:'TestProvider', Output:'private output' };
  const category = patch => goFailureCategory({ status:1, stderr:'private error',
    stdout:'bad data\n' + JSON.stringify({ ...event, ...patch }) }, expected);
  assert.equal(category({}), 'fail harness/providers/TestProvider');
  assert.equal(category({ Test:'private name' }), 'fail harness/providers');
  assert.equal(category({ Package:'private package' }), 'process');
  assert.equal(category({ Action:'private action' }), 'process');
  assert.equal(goFailureCategory({ error:{code:'ETIMEDOUT'} }, expected), 'timeout');
});

test('provider failure stage requires an exact allowlisted marker in the failed child', () => {
  const child = 'TestProviderSessionWithMiddlewareProcess/WikiOwnerFlow-swift';
  const js = child.replace('swift', 'js');
  const expected = { [pkg]: [child, js] };
  const marker = '    provider_owner_wiki_client_test.go:98: provider Swift stream closed before ready';
  const classify = (output, source = child) => goFailureCategory({
    ...stream([event('output', source, output), event('fail', child)]), status: 1
  }, expected);
  const failure = 'fail ' + pkg + '/' + child;
  assert.equal(classify(marker + '\n'), failure + ' swift_stream_closed');
  assert.equal(classify(marker.replace('stream closed before ready', 'compile timeout')), failure + ' swift_compile_timeout');
  const helper = marker.replace('provider_owner_wiki_client_test.go:98', 'provider_session_middleware_test.go:1139');
  assert.equal(classify(helper + '\n'), failure + ' swift_stream_closed');
  const diagnostic = helper.replace('provider Swift stream closed before ready',
    'provider swift owner diagnostic: projection_snapshot http_unavailable');
  assert.equal(classify(diagnostic + '\n'), failure + ' swift_projection_snapshot_http_unavailable');
  assert.equal(classify(diagnostic.replace('projection_snapshot', 'secret')), failure);
  assert.equal(classify(diagnostic.replace('http_unavailable', 'unknown')), failure);
  assert.equal(classify(diagnostic + ' extra'), failure);
  assert.equal(classify(diagnostic, js), failure);
  assert.equal(goFailureCategory({
    ...stream([event('output', js, diagnostic), event('fail', js)]), status: 1
  }, expected), 'fail ' + pkg + '/' + js);
  assert.equal(classify(helper.replace('session_middleware', 'other')), failure);
  assert.equal(classify(helper + ' /private/secret'), failure);
  assert.equal(classify(marker + ' /private/secret'), failure);
  assert.equal(classify(marker, js), failure);
  assert.equal(classify('provider Swift stream closed before ready'), failure);
});

test('diagnostics isolation marker must occur once in the verified parent', async () => {
  const {verifyDiagnosticsIsolation} = await import('./probe-go.mjs');
  const name = 'TestDiagnosticsV1PrivateIsolation';
  const suite = 'internal/harnessauth';
  const Package = 'github.com/irinery/pocketkernel/' + suite;
  const line = {Package, Action:'output', Test:name,
    Output:'    diagnostics_v1_isolation_integration_test.go:86: DIAGNOSTICS_V1_ISOLATION_OK\n'};
  const verify = (...events) => verifyDiagnosticsIsolation({status:0,stderr:'',
    stdout:[...events, {Package,Action:'pass',Test:name}, {Package,Action:'pass'}].map(row => JSON.stringify(row)).join('\n')},
    {[suite]:[name]});
  verify(line);
  assert.throws(() => verify());
  assert.throws(() => verify(line,line));
  assert.throws(() => verify({...line, Test:'TestDiagnosticsV1IsolationHostChild'}));
  assert.throws(() => verify({...line, Output:line.Output + 'extra'}));
  assert.throws(() => verify(line, {Package,Action:'skip',Test:name}));
});
