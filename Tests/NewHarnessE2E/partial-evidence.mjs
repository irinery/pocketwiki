import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { DEFAULT_FIXTURE_SEED as seed } from '../Harness/runtime/fixture-identities.mjs';
import { validateMemoryObservations } from './memory-observations.mjs';
import { validateDiagnosticsObservations } from './diagnostics-observations.mjs';

const maximum = 16384;
const rejection = 'prova parcial inválida';
const missing = new Map([
  ['SERVICE-0013', ['production_binding_and_capture_authority', 'production_recall_lease',
    'authorized_recovery', 'export_approval', 'product_client_replay', 'pinned_e2_and_swift_parity']],
  ['SERVICE-0016', ['negotiated_log_export', 'run_authorization', 'public_registration', 'production_provisioning']]
]);

// The expected identity, binary pin and mode come from the invoking runner,
// never from an artifact. Partial observations cannot produce a CaseResult.
export function verifyPartialBytes(bytes, { scenario, identity, crossUID, binarySHA256 }) {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length > maximum || !missing.has(scenario) ||
        typeof crossUID !== 'boolean') throw new Error();
    const report = JSON.parse(bytes.toString('utf8'));
    const { elapsed_ms, observations } = report;
    if (!Number.isSafeInteger(elapsed_ms) || elapsed_ms < 1 || elapsed_ms > 180000 ||
        !same(report, { version:2, scenario, status:'partial', gate_passed:false, seed, auth_mode:'host_local',
          identity, elapsed_ms, observations, missing:missing.get(scenario) }) ||
        !bytes.equals(Buffer.from(JSON.stringify(report, null, 2) + '\n'))) throw new Error();
    if (scenario === 'SERVICE-0013') {
      validateMemoryObservations(observations, { crossUID });
    } else {
      validateDiagnosticsObservations(observations, {
        kernelSHA:identity.pocketkernel_sha, binarySHA256, immutableExecutable:crossUID
      });
    }
    return { scenario, status:'partial', gate_passed:false, cross_uid:crossUID,
      report_sha256:createHash('sha256').update(bytes).digest('hex') };
  } catch {
    throw new Error(rejection);
  }
}

// Reopen the exact bytes just written. Never echo a rejected document,
// filename, system error or private observation to the CI log.
export async function verifyPartialFile(file, original, expected) {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid() ||
          (info.mode & 0o7777) !== 0o600 || info.size > maximum || info.size !== original.length) throw new Error();
      const bytes = Buffer.alloc(info.size + 1);
      if ((await handle.read(bytes)).bytesRead !== info.size || !bytes.subarray(0, info.size).equals(original)) throw new Error();
      return verifyPartialBytes(bytes.subarray(0, info.size), expected);
    } finally { await handle.close(); }
  } catch {
    throw new Error(rejection);
  }
}
