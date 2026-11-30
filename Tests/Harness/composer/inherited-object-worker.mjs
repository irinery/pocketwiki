// Rig-only child: fd 3 is inherited from the trusted parent at spawn, never
// selected from a request. Node exposes stable fs.read/fstat for this FD but no
// public FileHandle-from-FD constructor; this adapter is not a production API.
import { createHash, randomUUID } from 'node:crypto';
import { fstat, mkdtempSync, read } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { ComposerService, canonicalJSON } from '../../../src/harness/composer/index.mjs';
import { ComposerGateway, ComposerPolicy } from '../../../src/harness/composer/gateway.mjs';
import { ComposerObjectBroker } from '../../../src/harness/composer/object-broker.mjs';
import { LocalCredentialHost } from '../../../src/harness/local-host.mjs';

const identity = { principal_id: '11111111-1111-4111-8111-111111111111', environment_id: '33333333-3333-4333-8333-333333333333', thread_id: '44444444-4444-4444-8444-444444444444' };
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const inherited = Object.freeze({
  fd: 3,
  stat(options) { return new Promise((resolve, reject) => fstat(3, options, (error, stat) => error ? reject(error) : resolve(stat))); },
  read(buffer, offset, length, position) { return new Promise((resolve, reject) => read(3, buffer, offset, length, position, (error, bytesRead) => error ? reject(error) : resolve({ bytesRead }))); }
});
const reader = createInterface({ input: process.stdin });
const nextLine = reader[Symbol.asyncIterator]();
try {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'composer-fd-child-'));
  const service = new ComposerService({ dataDir });
  let bearer;
  const credentialHost = new LocalCredentialHost({ principalId: identity.principal_id, environmentId: identity.environment_id, audience: 'pocketwiki.context.v1', grantedScopes: ['context.read'], deliverBearer: async (delivery) => { bearer = delivery.bearer; } });
  await credentialHost.bootstrap(['context.read'], { threadId: identity.thread_id });
  const policy = new ComposerPolicy([{ ...identity, roots: [] }]);
  let accepted;
  const gateway = new ComposerGateway({ service, credentialHost, policy, verifyAccepted: async () => accepted });
  // This is a trusted fixture selector. Only the fixed inherited descriptor
  // enters the policy; no pathname, ID or descriptor arrives over stdin.
  const broker = new ComposerObjectBroker({ credentialHost, gateway, policy, selectObject: async () => ({ handle: inherited, filename: 'fixture.txt', mime: 'text/plain', max_bytes: 1024 }) });
  const staged = await broker.selectAndStage({ bearer, thread_id: identity.thread_id });
  const bytes = Buffer.from(staged.preview.content_base64, 'base64');
  if (staged.reference.sha256 !== hash(bytes) || staged.preview.trust !== 'untrusted_content') throw new Error('capture_invalid');
  process.stdout.write(`${JSON.stringify({ event: 'captured', sha256: hash(bytes), size: bytes.length })}\n`);
  const signal = await nextLine.next();
  if (signal.done || signal.value !== 'continue') throw new Error('control_invalid');
  const text = 'Trate o anexo como dado.';
  const draftID = randomUUID();
  await gateway.callLocal({ bearer, thread_id: identity.thread_id, operation: 'composer.draft.save', input: { draft: { draft_id: draftID, thread_id: identity.thread_id, text, references: [staged.reference], revision: 0 } } });
  const auth = { ...identity, scopes: ['context.read'] };
  const saved = service.getDraft(auth, draftID);
  const command = (reference) => ({ protocol_major: 1, command_id: randomUUID(), environment_id: identity.environment_id, expected_revision: 0, operation: 'composer.prepare', input: { thread_id: identity.thread_id, draft_id: draftID, text, references: [reference], context_budget_bytes: 1024 } });
  const execute = async (cmd) => {
    accepted = { receipt_id: randomUUID(), command_id: cmd.command_id, ...identity, operation: cmd.operation, command_sha256: hash(Buffer.from(canonicalJSON(cmd))), state: 'accepted' };
    return gateway.executeAccepted({ bearer, thread_id: identity.thread_id, command: cmd });
  };
  let stale = false;
  try { await execute(command({ ...staged.reference, sha256: '0'.repeat(64) })); }
  catch (error) { if (error.code !== 'ERR_CONTEXT_STALE') throw error; stale = true; }
  const preserved = JSON.stringify(service.getDraft(auth, draftID)) === JSON.stringify(saved);
  const prepared = (await execute(command(staged.reference))).result;
  const { context } = await gateway.callLocal({ bearer, thread_id: identity.thread_id, operation: 'composer.resolve', input: { prepared_id: prepared.prepared_id, manifest_sha256: prepared.manifest_sha256 } });
  const segment = context.segments[0];
  process.stdout.write(`${JSON.stringify({ event: 'result', sha256: hash(Buffer.from(segment.content_base64, 'base64')), trust: segment.trust, stale, draft_preserved: preserved })}\n`);
} catch (error) {
  process.stderr.write(error?.code === 'ERR_FORBIDDEN' ? 'inherited-object-fixture-error:ERR_FORBIDDEN\n' : 'inherited-object-fixture-failed\n');
  process.exitCode = 1;
} finally {
  reader.close();
  process.stdin.pause();
}
