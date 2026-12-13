import { createHash, randomBytes } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fitsProviderSocket } from './probe-go.mjs';
import { providerArtifact } from './providers-proof.mjs';
import { probe } from './service-probes.mjs';

export async function runProvidersService({ kernelRoot, middlewareRoot, artifactDir, tempHome, identity, deadline }) {
  const home = path.join(await realpath(tempHome), 'providers');
  if (!fitsProviderSocket(home)) {
    throw Object.assign(new Error('SERVICE-0003 exige um caminho curto para o socket Unix. Use TMPDIR=/tmp.'), { exitCode:2 });
  }
  await mkdir(home, { mode:0o700 });
  const nonce = randomBytes(16).toString('hex');
  const filename = 'providers-service.json';
  const relative = path.posix.join(path.basename(artifactDir), filename);
  try {
    const local = await probe('SERVICE-0003', home, identity, kernelRoot, middlewareRoot, deadline);
    const bytes = providerArtifact(identity, nonce, local.observations);
    if (Date.now() > deadline) throw new Error();
    await writeFile(path.join(artifactDir, filename), bytes, { flag:'wx', mode:0o600 });
    return { ok:true, artifacts:[relative], evidence:{
      providers_nonce:nonce, providers_proof_path:relative, providers_proof_sha256:createHash('sha256').update(bytes).digest('hex')
    } };
  } catch {
    // Keep untrusted provider output and all process credentials out of JUnit.
    console.error('SERVICE-0003: falha na execução do owner ou na verificação das provas de agente');
    return { ok:false, artifacts:[] };
  }
}
