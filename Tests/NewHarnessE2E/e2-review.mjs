import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { aggregateWithJUnit, readVerifiedServiceProof } from './gate-aggregator.mjs';
import matrix from '../../docs/rfcs/new-harness/matriz-verificacao.json' with { type: 'json' };
import { DEFAULT_FIXTURE_SEED } from '../Harness/runtime/fixture-identities.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const expected = matrix.cases.filter(c => c.stage <= 2).flatMap(c => c.surfaces.map(s => c.id + '/' + s));

async function digestEvidence(file) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  if (!bytes) throw new Error('empty E2 evidence');
  return {bytes, sha256:hash.digest('hex')};
}

// Only public rig filenames can appear in the portable copy of gate.json.
// A new or unexpected name stays on the producing runner.
export function reviewPath(relative) {
  const [dir, ...parts] = relative.split('/');
  if (!/^e2-(?:macos|web|contract-00|service-00(?:02|03|05|06|07|13|16))$/.test(dir)) return false;
  if (parts.length === 1 && parts[0] === dir + '.junit.xml') return true;
  const file = parts.join('/');
  return /^(?:contract-0[1-9]\.log|service-0002(?:\.log|-receipts-events\.json)|(?:providers|composer|permissions|workspaces|memory|diagnostics)-service\.json)$/.test(file) ||
    /^(?:legacy-(?:web|macos)\.log|legacy-macos\.xcresult\.summary\.json|ui-0002-(?:web|macos)\.log)$/.test(file) ||
    /^(?:ui-0002-web\/legacy-web\/)?legacy-web(?:\.png|-runtime-fallback\.png|-trace\.zip|-evidence\.json|-process\.log)$/.test(file) ||
    /^ui-0002-(?:web|macos)\/(?:identity\.json|result\.json|replay-proof\.json|host\.log|legacy-macos\.(?:summary\.json|runtime-proof\.json|runtime-fallback\.png)|runtime-(?:connect|accepted|replay|legacy|incompatible)(?:\.png|-before-release\.png|-trace\.zip|\.summary\.json))$/.test(file);
}

export async function recordE2Review(reports, target, destination) {
  const {gate, junit} = await aggregateWithJUnit('E2', reports, target);
  if (!gate.gate_passed || gate.seed !== DEFAULT_FIXTURE_SEED || gate.auth_mode !== 'host_local' ||
      gate.cases.length !== 12 || !expected.every(key => gate.cases.some(row => row.key === key))) {
    throw new Error('incomplete E2 review');
  }
  const files = {};
  const shards = new Map();
  for (const file of reports) {
    const name = path.basename(file, '.json');
    if (shards.has(name)) throw new Error('duplicate E2 shard');
    shards.set(name, await realpath(path.dirname(file)));
  }
  // The same-host workflow uses one service per shard plus both UI shards.
  if (shards.size !== 10 || !shards.has('e2-macos') || !shards.has('e2-web')) throw new Error('incomplete E2 shards');
  for (const [key, name, base] of [
    ['LEGACY-00/web','e2-web','legacy-web-trace.zip'],
    ['SERVICE-0002/service','e2-service-0002','service-0002-receipts-events.json'],
    ...Array.from({length:9}, (_,i) => ['CONTRACT-00/service','e2-contract-00','contract-0' + (i+1) + '.log'])
  ]) {
    const relative = name + '/' + base;
    if (!gate.cases.find(r => r.key === key).artifact_paths.includes(relative)) throw new Error('missing E2 evidence');
    files[base] = await digestEvidence(path.join(shards.get(name), relative));
  }
  const portable = gate.cases.every(row => row.artifact_paths.every(reviewPath));
  const bytes = Buffer.from(JSON.stringify(gate, null, 2) + '\n');
  await writeFile(destination, bytes, {flag:'wx',mode:0o600});
  if (!(await readVerifiedServiceProof(await realpath(destination), {requirePrivate:true})).equals(bytes)) throw new Error('E2 gate file mismatch');
  const {cases, ...header} = gate;
  return {gate:portable ? gate : {...header, cases:cases.map(({key,status}) => ({key,status}))},
    gate_sha256:sha256(bytes), files, junit};
}
