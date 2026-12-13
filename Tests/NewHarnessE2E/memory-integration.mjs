import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { currentProbeStep, probe, requireHostedMac } from './service-probes.mjs';
import { memoryArtifact } from './memory-proof.mjs';

export async function assertMemoryHost() {
  try {
    requireHostedMac();
    const parent = process.env.PK_RECALL_IMMUTABLE_PARENT;
    if (!/^\/private\/tmp\/nh-recall\.[a-zA-Z0-9]{8}\/published$/.test(parent) || await realpath(parent) !== parent) throw new Error();
    const outer = await lstat(path.dirname(parent));
    if (!outer.isDirectory() || outer.uid !== process.geteuid() || (outer.mode & 0o7777) !== 0o700) throw new Error();
    for (const directory of [parent, path.join(parent,'a'), path.join(parent,'b')]) {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.dev !== outer.dev || info.uid !== 0 || info.gid !== process.getegid() || (info.mode & 0o7777) !== 0o550) throw new Error();
    }
  } catch {
    throw Object.assign(new Error('SERVICE-0013 exige macOS hospedado com leitura imutável entre UIDs'), {exitCode:2});
  }
}

export async function runMemoryIntegration({kernelRoot, middlewareRoot, artifactDir, tempHome, identity, deadline}) {
  await assertMemoryHost();
  const nonce = randomBytes(16).toString('hex');
  const home = path.join(await realpath(tempHome), 'memory-host');
  await mkdir(home, {mode:0o700});
  const filename = 'memory-service.json';
  const relative = path.posix.join(path.basename(artifactDir), filename);
  const start = Date.now();
  let phase;
  try {
    const {observations} = await probe('SERVICE-0013', home, identity, kernelRoot, middlewareRoot, deadline);
    phase = 'validação da memória';
    await assertMemoryHost();
    const bytes = memoryArtifact(identity, nonce, Date.now() - start, observations);
    if (Date.now() > deadline) throw new Error();
    phase = 'gravação da prova';
    await writeFile(path.join(artifactDir,filename), bytes, {flag:'wx', mode:0o600});
    if (Date.now() > deadline) throw new Error();
    return {ok:true, artifacts:[relative], evidence:{memory_nonce:nonce, memory_proof_path:relative,
      memory_proof_sha256:createHash('sha256').update(bytes).digest('hex')}};
  } catch {
    console.error('SERVICE-0013: falha em ' + (phase ?? currentProbeStep()) + ' (' + (Date.now() - start) + ' ms)');
    return {ok:false, artifacts:[]};
  }
}
