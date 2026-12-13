import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyGoTests, verifyProviderClients } from './probe-go.mjs';
import { aggregateReports } from './gate-aggregator.mjs';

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
