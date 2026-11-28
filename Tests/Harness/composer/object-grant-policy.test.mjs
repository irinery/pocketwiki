import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import test from 'node:test';
import { ComposerPolicy } from '../../../src/harness/composer/gateway.mjs';

const owner = { principal_id: '11111111-1111-4111-8111-111111111111', environment_id: '33333333-3333-4333-8333-333333333333', thread_id: '44444444-4444-4444-8444-444444444444', scopes: ['context.read'] };
const other = { ...owner, thread_id: '44444444-4444-4444-8444-444444444445' };

test('concessão de descritor mantém escopo, limite e revogação', async () => {
  const file = new URL('./draft-corpus.json', import.meta.url);
  const expected = readFileSync(file);
  const handle = await open(file, 'r');
  try {
    const policy = new ComposerPolicy([owner, other].map(({ principal_id, environment_id, thread_id }) => ({ principal_id, environment_id, thread_id, roots: [] })));
    assert.throws(() => policy.grantObject(owner, { handle, filename: 'test.txt', mime: 'text/plain', max_bytes: expected.length - 1 }), (e) => e.code === 'ERR_FORBIDDEN');
    const token = policy.grantObject(owner, { handle, filename: 'test.txt', mime: 'text/plain', max_bytes: expected.length });
    assert.deepEqual((await policy.captureObject(owner, token)).bytes, expected);
    await assert.rejects(policy.captureObject(other, token), (e) => e.code === 'ERR_FORBIDDEN');
    await assert.rejects(policy.captureObject(owner, {}), (e) => e.code === 'ERR_FORBIDDEN');
    const pending = policy.captureObject(owner, token);
    policy.revokeObject(token);
    await assert.rejects(pending, (e) => e.code === 'ERR_FORBIDDEN');
    await assert.rejects(policy.captureObject(owner, token), (e) => e.code === 'ERR_FORBIDDEN');
  } finally { await handle.close(); }
});
