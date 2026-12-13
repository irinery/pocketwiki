import { parseUnique } from './private-json.mjs';
import { fstatSync, writeSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';

// Test-only one-shot worker. The Kernel supplies the checked scope and FD
// identity on private stdin after licensing both resources. No bearer or
// pathname for the granted tree is sent to this process.
async function run() {
  const [writerRoot, readerPath] = process.argv.slice(2);
  if (!writerRoot || !readerPath || !path.isAbsolute(writerRoot) || !path.isAbsolute(readerPath)) throw new Error();
  // Legacy fixtures send only a 4 KiB grant. Prompt consumers append a
  // length-bound UTF-8 question after LF, including any embedded newlines.
  const headerLimit = 4096, questionLimit = 2000 * 4;
  const input = Buffer.allocUnsafe(headerLimit + 1 + questionLimit);
  let length = 0;
  for await (const chunk of process.stdin) {
    if (length + chunk.length > input.length) throw new Error();
    length += chunk.copy(input, length);
  }
  const frame = input.subarray(0, length);
  const split = frame.indexOf(10);
  const header = split === -1 ? frame : frame.subarray(0, split);
  if (header.length > headerLimit) throw new Error();
  const utf8 = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true });
  const { grant, descriptor, wait_after_read, question_bytes, immutable_reader_gid } = parseUnique(utf8.decode(header));
  let question = 'postgres inherited';
  if (split === -1) {
    if (question_bytes !== undefined) throw new Error();
  } else {
    if (wait_after_read !== undefined || question_bytes !== length - split - 1 ||
        question_bytes < 1 || question_bytes > questionLimit) throw new Error();
    question = utf8.decode(frame.subarray(split + 1));
  }
  const { principal_id, environment_id, project_id, thread_id } = grant;
  if (immutable_reader_gid !== undefined &&
      (process.platform !== 'darwin' || process.geteuid() === 0 || immutable_reader_gid !== process.getegid())) throw new Error();
  const assertDescriptor = () => {
    const stat = fstatSync(3, { bigint:true });
    const allowed = immutable_reader_gid === undefined
      ? stat.uid === BigInt(process.geteuid()) && (stat.mode & 0o077n) === 0n
      : stat.uid === 0n && stat.gid === BigInt(immutable_reader_gid) && (stat.mode & 0o7777n) === 0o550n;
    if (!stat.isDirectory() || stat.dev.toString() !== descriptor.dev || stat.ino.toString() !== descriptor.ino || !allowed) throw new Error();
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
      const completion = await useGrant({ rootFd:3, readerPath, immutableReaderGid:immutable_reader_gid });
      assertDescriptor();
      return completion;
    }
  });
  const result = await memory.recallScoped({ principal_id, environment_id, aggregate_id:project_id, thread_id, scopes:['context.read'] }, {
    environment_id, project_id, thread_id, question, include_personal_note:false
  });
  if (wait_after_read) {
    // No result payload is sent when the controller cancels at this barrier.
    writeSync(1, 'ready\n');
    await new Promise(resolve => setTimeout(resolve, 5_000));
  }
  const reply = split === -1 ? result : { ...result, question_sha256:createHash('sha256').update(question).digest('hex') };
  process.stdout.write(JSON.stringify(reply));
}

try { await run(); }
catch { process.exitCode = 1; }
