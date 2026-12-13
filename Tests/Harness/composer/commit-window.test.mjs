import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComposerCommandService } from '../../../src/harness/composer/command.mjs';
import { composerDeadline, digest, STAGING_TTL_MS } from '../../../src/harness/composer/service.mjs';

for (const change of ['expire', 'revoke']) {
  test('prepare verifica novamente no commit após resolver a última citação — ' + change, async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'composer-window-'));
    const auth = { principal_id: randomUUID(), environment_id: randomUUID(), thread_id: randomUUID(), scopes: ['context.read'] };
    const bytes = Buffer.from('trecho');
    const quote = { reference_id: randomUUID(), kind: 'quote', message_id: randomUUID(),
      sha256: digest(bytes), size_bytes: bytes.length, trust: 'untrusted_content' };
    const deadline = composerDeadline();
    let now = Date.now(), revoked = false;
    const service = new ComposerCommandService({ dataDir, now: () => now, sourceResolver: async () => {
      if (change === 'expire') now += STAGING_TTL_MS;
      else revoked = true;
      return { bytes };
    } });
    const { reference } = service.stage(auth, { thread_id: auth.thread_id, filename: 'teste.txt', mime: 'text/plain',
      content_base64: bytes.toString('base64') });
    now += 1000;
    const input = { thread_id: auth.thread_id, draft_id: randomUUID(), text: 'Analise.', references: [reference, quote] };
    service.saveDraft(auth, { ...input, revision: 0 });
    deadline.guardCommit(() => {
      if (revoked) throw Object.assign(new Error('revogado'), { code: 'ERR_FORBIDDEN' });
    });
    const command = { protocol_major: 1, command_id: randomUUID(), environment_id: auth.environment_id, expected_revision: 0,
      operation: 'composer.prepare', input: { ...input, context_budget_bytes: 1024 } };
    await assert.rejects(service.executeCommand(auth, command, deadline),
      { code: change === 'expire' ? 'ERR_CONTEXT_STALE' : 'ERR_FORBIDDEN' });
    const reopened = new ComposerCommandService({ dataDir });
    for (const state of [service.state, reopened.state]) {
      assert.equal(state.commands.length, 0);
      assert.equal(state.prepared.length, 0);
      assert.equal(state.drafts[0].revision, 1);
    }
  });
}
