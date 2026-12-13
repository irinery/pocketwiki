// Darwin sockaddr_un.sun_path has 104 bytes including the terminator.
// Go's t.TempDir appends a test name, random uint32 and numbered subdir.
export function fitsProviderSocket(home) {
  return Buffer.byteLength(home + '/TestMiddlewareProcessThroughHTTPHost4294967295/999/s') < 104;
}

const clientStages = new Map([
  ['provider Swift compile timeout', 'swift_compile_timeout'],
  ['provider Swift compile canceled', 'swift_compile_canceled'],
  ['provider Swift compiler exit', 'swift_compile_exit'],
  ['provider Swift compiler start failed', 'swift_compile_start'],
  ['provider Swift stream closed before ready', 'swift_stream_closed'],
  ['provider client before ready timeout', 'before_ready_timeout'],
  ['provider client before ready failed', 'before_ready_failed'],
  ['provider client selection effects mismatch', 'selection_effects_mismatch'],
  ['provider client after revoke timeout', 'after_revoke_timeout'],
  ['provider client after revoke failed', 'after_revoke_failed'],
  ['provider client grant transition failed', 'grant_transition_failed'],
  ['provider client revocation signal failed', 'revocation_signal_failed'],
  ['provider client bootstrap write failed', 'bootstrap_write_failed'],
  ['provider client trailing output', 'trailing_output'],
  ['provider client exit failed', 'exit_failed'],
  ['provider client start failed', 'start_failed']
]);

// Swift exits with a private code. Only the finite set decoded by the Go
// parent may reach CI, and only on the Swift subtest.
const swiftStages = new Map();
for (const stage of ['bootstrap', 'schema', 'initial_snapshot', 'seed_submit', 'seed_duplicate', 'seed_result',
  'stream_open', 'projection_snapshot', 'live_submit', 'live_duplicate', 'live_result',
  'projection_replay', 'projection_contents', 'revocation_snapshot']) {
  for (const cause of ['invariant', 'transport', 'transport_timeout', 'http_bad_request', 'http_forbidden',
    'http_not_found', 'http_conflict', 'http_unavailable', 'http_other', 'http_rate_limited']) {
    swiftStages.set('provider swift owner diagnostic: ' + stage + ' ' + cause, 'swift_' + stage + '_' + cause);
  }
}

// The expected suite is fixed by the runner. Never echo untrusted event
// output, unknown identifiers or the child's error text into the job log.
export function goFailureCategory(result, expected) {
  if (result?.error?.code === 'ETIMEDOUT') return 'timeout';
  if (typeof result?.stdout !== 'string') return 'process';
  const stages = new Map();
  for (const line of result.stdout.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.Action === 'output' && event.Package === 'github.com/irinery/pocketkernel/harness/datastore' &&
        /^TestProviderSessionWithMiddlewareProcess\/WikiOwnerFlow-(?:js|swift)$/.test(event.Test) &&
        typeof event.Output === 'string') {
      // Go attributes Fatal calls in t.Helper() to the parent test file.
      const label = /^\s*provider_(?:owner_wiki_client|session_middleware)_test\.go:\d+: ([a-zA-Z _:]{1,80})\n?$/.exec(event.Output)?.[1];
      const stage = clientStages.get(label) ?? (event.Test.endsWith('-swift') && swiftStages.get(label));
      if (stage) stages.set(event.Test, stage);
    }
    if (!['fail', 'skip', 'build-fail'].includes(event?.Action)) continue;
    for (const [pkg, tests] of Object.entries(expected)) {
      if (event.Package !== 'github.com/irinery/pocketkernel/' + pkg) continue;
      const name = tests.find(test => test === event.Test);
      const stage = pkg === 'harness/datastore' && name && stages.get(name);
      return event.Action + ' ' + pkg + (name ? '/' + name : '') + (stage ? ' ' + stage : '');
    }
  }
  return result.status === 0 && !result.error ? 'event-validation' : 'process';
}

// Accept only completed, named Go tests in the intended packages. Preserve
// verbose output in memory for the service-specific parsers, never in reports.
export function verifyGoTests(result, expected, checkOutput) {
  if (result?.status !== 0 || result.error || typeof result.stdout !== 'string') throw new Error('go test failed');
  const passed = new Set();
  const packages = new Set();
  const output = [];
  for (const line of result.stdout.trimEnd().split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { throw new Error('invalid go test stream'); }
    const pkg = event?.Package?.replace(/^github\.com\/irinery\/pocketkernel\//, '');
    if (!Object.hasOwn(expected, pkg) || event.Package !== 'github.com/irinery/pocketkernel/' + pkg ||
        ['skip', 'fail', 'build-fail'].includes(event.Action) || packages.has(pkg)) throw new Error('unexpected test result');
    if (event.Action === 'output') {
      if (typeof event.Output !== 'string') throw new Error('invalid go test output');
      checkOutput?.(pkg, event.Test, event.Output);
      if (event.Test && expected[pkg].includes(event.Test)) output.push(event.Output);
    }
    if (event.Action !== 'pass') continue;
    if (!event.Test) packages.add(pkg);
    else {
      const key = pkg + ':' + event.Test;
      if (passed.has(key)) throw new Error('repeated test result');
      passed.add(key);
    }
  }
  for (const [pkg, tests] of Object.entries(expected)) {
    if (!packages.has(pkg) || !tests.length || tests.some(test => !passed.has(pkg + ':' + test))) {
      throw new Error('incomplete test result');
    }
  }
  return { status: 0, stdout: output.join('') };
}

export function checkProviderOutput(pkg, name, output) {
  const session = 'TestProviderSessionWithMiddlewareProcess/';
  if (!output.includes('provider rig language=') && !output.includes('PROVIDER_LOST_ACK_PROOF')) return;
  const marker = /^ +provider_session_middleware_test\.go:[1-9]\d*: (?:provider rig language=(js|swift)|PROVIDER_LOST_ACK_PROOF) [^\r\n]+\n$/.exec(output);
  if (!marker || pkg !== 'harness/datastore' ||
      name !== session + (marker[1] ? 'WikiOwnerFlow-' + marker[1] : 'LostACKRestart')) {
    throw new Error('unexpected provider proof source');
  }
}

export function verifyProviderClients(stdout, identity) {
  const lines = stdout.split('\n').filter(line => line.includes('provider rig language='));
  const clients = ['js', 'swift'];
  const tail = ' wiki_sha=' + identity.pocketwiki_sha + ' wiki_dirty=false kernel_sha=' + identity.pocketkernel_sha +
    ' kernel_dirty=false schema_sha256=' + identity.schema_sha256;
  if (lines.length !== clients.length || !clients.every(client =>
    lines.some(line => line.endsWith('provider rig language=' + client + tail)))) throw new Error('provider identity mismatch');
  return clients;
}

const restart = Object.freeze({
  owner_restarted:true, lost_ack:true, duplicates:2, receipts:1, bindings:1, provider_events:2,
  replay_adapter_calls:0, same_result:true, old_bearer_denied:true, foreign_result_denied:true
});

export function verifyLostAck(stdout) {
  const lines = stdout.split(/\r?\n/).filter(line => line.includes('PROVIDER_LOST_ACK_PROOF'));
  const match = /^ +provider_session_middleware_test\.go:[1-9]\d*: PROVIDER_LOST_ACK_PROOF (\{.*\})$/.exec(lines[0] || '');
  if (lines.length !== 1 || match?.[1] !== JSON.stringify(restart)) throw new Error('invalid provider restart evidence');
  return { ...restart };
}

// The isolated diagnostics parent consumes both output streams from the host.
// Only this named test, after the child has finished, may emit the success marker.
export function verifyDiagnosticsIsolation(result, expected) {
  let seen = false;
  const verified = verifyGoTests(result, expected, (pkg, name, output) => {
    if (!output.includes('DIAGNOSTICS_V1_ISOLATION_OK')) return;
    if (seen || pkg !== 'internal/harnessauth' || name !== 'TestDiagnosticsV1PrivateIsolation' ||
        !/^ +diagnostics_v1_isolation_integration_test\.go:[1-9]\d*: DIAGNOSTICS_V1_ISOLATION_OK\n$/.test(output)) {
      throw new Error('invalid diagnostics isolation marker');
    }
    seen = true;
  });
  if (!seen) throw new Error('missing diagnostics isolation marker');
  return verified;
}
