import assert from 'node:assert/strict';
import test from 'node:test';
import { ComposerService } from '../../../src/harness/composer/service.mjs';

test('expiração usa a menor sequência ativa por dono, conserva pins e evita persistência sem mudança', () => {
  const now = 1_000_000;
  const events = [
    { owner: 'a', seq: 2 }, { owner: 'a', seq: 3 }, { owner: 'b', seq: 3 },
    { owner: 'b', seq: 4, committed_at_ms: now - 599_999 }
  ].map(event => ({ committed_at_ms: now - 600_000, ...event }));
  const expired = { expires_at_ms: now };
  const active = { expires_at_ms: now + 1 };
  const pinned = { ...expired, pins: ['active'], segments: [1], manifest: [2] };
  const unpinned = { ...pinned, pins: [] };
  const state = {
    staging: [expired, active], sources: [active, expired], drafts: [expired], prepared: [pinned, unpinned],
    events, snapshots: [
      { ...active, owner: 'a', as_of_seq: 4 }, { ...active, owner: 'a', as_of_seq: 2 },
      { ...expired, owner: 'b', as_of_seq: 1 }
    ]
  };
  let writes = 0;
  const collect = () => ComposerService.prototype._collectExpired.call({ now: () => now, state, _persist() { writes++; } });
  collect();
  assert.deepEqual(state.events, [events[1], events[3]]);
  assert.deepEqual(state.staging, [active]);
  assert.deepEqual(state.sources, [active]);
  assert.deepEqual(state.drafts, []);
  assert.deepEqual(pinned.segments, [1]);
  assert.deepEqual(unpinned, { ...expired, pins: [], expired: true, segments: [], manifest: [] });
  collect();
  assert.equal(writes, 1);
});
