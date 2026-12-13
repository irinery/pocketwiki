import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { aggregateReportFiles, readVerifiedServiceProof } from './gate-aggregator.mjs';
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

// Only release exact JUnit generated for the approved matrix. Never copy
// arbitrary XML, paths, host logs, browser traces or event payloads into CI logs.
export function verifiedJUnit(bytes, rows) {
  if (!rows.length || rows.some(r => r.status !== 'passed' || !expected.includes(r.key))) throw new Error('invalid E2 rows');
  const surface = rows[0].key.split('/')[1];
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<testsuite name="NH-TEST E2/' + surface + '" tests="' + rows.length + '" failures="0" errors="0" skipped="0">\n' +
    rows.map(({key}) => {
      const [id, actual] = key.split('/');
      if (actual !== surface) throw new Error('mixed E2 surfaces');
      return '  <testcase classname="NH-TEST.' + surface + '" name="' + id + '"></testcase>';
    }).join('\n') + '\n</testsuite>\n';
  if (!bytes.equals(Buffer.from(xml))) throw new Error('unexpected E2 JUnit');
  return xml;
}

export async function recordE2Review(reports, target, destination) {
  const gate = await aggregateReportFiles('E2', reports, target);
  if (!gate.gate_passed || gate.seed !== DEFAULT_FIXTURE_SEED || gate.auth_mode !== 'host_local' ||
      gate.cases.length !== 12 || !expected.every(key => gate.cases.some(row => row.key === key))) {
    throw new Error('incomplete E2 review');
  }
  const bytes = Buffer.from(JSON.stringify(gate, null, 2) + '\n');
  await writeFile(destination, bytes, {flag:'wx',mode:0o600});
  if (!(await readFile(destination)).equals(bytes)) throw new Error('E2 gate file mismatch');
  const junit = {}, files = {};
  const shards = new Map();
  for (const file of reports) {
    const name = path.basename(file, '.json');
    if (shards.has(name)) throw new Error('duplicate E2 shard');
    shards.set(name, await realpath(path.dirname(file)));
  }
  // The same-host workflow uses one service per shard plus both UI shards.
  for (const [name, root] of shards) {
    const rows = gate.cases.filter(({key}) => {
      const [id, surface] = key.split('/');
      return name === 'e2-' + (surface === 'service' ? id.toLowerCase() : surface);
    });
    const relative = name + '/' + name + '.junit.xml';
    if (!rows.length || !rows.every(r => r.artifact_paths.includes(relative))) throw new Error('missing E2 JUnit');
    junit[name] = verifiedJUnit(await readVerifiedServiceProof(path.join(root, relative)), rows);
  }
  if (shards.size !== 10) throw new Error('incomplete E2 shards');
  for (const [key, name, base] of [
    ['LEGACY-00/web','e2-web','legacy-web-trace.zip'],
    ['SERVICE-0002/service','e2-service-0002','service-0002-receipts-events.json'],
    ...Array.from({length:9}, (_,i) => ['CONTRACT-00/service','e2-contract-00','contract-0' + (i+1) + '.log'])
  ]) {
    const relative = name + '/' + base;
    if (!gate.cases.find(r => r.key === key).artifact_paths.includes(relative)) throw new Error('missing E2 evidence');
    files[base] = await digestEvidence(path.join(shards.get(name), relative));
  }
  const {cases, ...header} = gate;
  return {gate:{...header, cases:cases.map(({key,status}) => ({key,status}))},
    gate_sha256:sha256(bytes), files, junit};
}
