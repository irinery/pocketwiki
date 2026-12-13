import { fstatSync, writeSync } from 'node:fs';
import path from 'node:path';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';

// Test-only one-shot worker. The Kernel supplies the checked scope and FD
// identity on private stdin after licensing both resources. No bearer or
// pathname for the granted tree is sent to this process.
async function run() {
  const [writerRoot, readerPath] = process.argv.slice(2);
  if (!writerRoot || !readerPath || !path.isAbsolute(writerRoot) || !path.isAbsolute(readerPath)) throw new Error();
  let input = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    if (input.length + chunk.length > 4096) throw new Error();
    input = Buffer.concat([input, chunk]);
  }
  const { grant, descriptor, wait_after_read } = JSON.parse(input.toString('utf8'));
  const { principal_id, environment_id, project_id, thread_id } = grant;
  const assertDescriptor = () => {
    const stat = fstatSync(3, { bigint:true });
    if (!stat.isDirectory() || stat.dev.toString() !== descriptor.dev || stat.ino.toString() !== descriptor.ino ||
        stat.uid !== BigInt(process.geteuid()) || (stat.mode & 0o077n) !== 0n) throw new Error();
  };
  assertDescriptor();
  const matches = (identity, namespace) => identity.principal_id === principal_id &&
    namespace.environment_id === environment_id && namespace.project_id === project_id && namespace.thread_id === thread_id;
  const memory = new MemoryHarnessService({ root:writerRoot,
    policy:async (identity, { namespace, scope, personal }) => scope === 'context.read' && !personal && matches(identity, namespace),
    association:async (identity, namespace) => matches(identity, namespace),
    withRecallGrant:async (request, useGrant) => {
      if (request.signal.aborted || request.personal || request.scope !== 'context.read' || !matches(request, request.namespace)) {
        throw new Error();
      }
      assertDescriptor();
      const completion = await useGrant({ rootFd:3, readerPath });
      assertDescriptor();
      return completion;
    }
  });
  const result = await memory.recallScoped({ principal_id, environment_id, aggregate_id:project_id, thread_id, scopes:['context.read'] }, {
    environment_id, project_id, thread_id, question:'postgres inherited', include_personal_note:false
  });
  if (wait_after_read) {
    // No result payload is sent when the controller cancels at this barrier.
    writeSync(1, 'ready\n');
    await new Promise(resolve => setTimeout(resolve, 5_000));
  }
  process.stdout.write(JSON.stringify(result));
}

try { await run(); }
catch { process.exitCode = 1; }
