import assert from 'node:assert/strict';
import test from 'node:test';
import { rankMemoryRecall } from '../../../src/memory/store.mjs';
import { MemoryHarnessService } from '../../../src/harness/memory/service.mjs';

const options = { maxCharacters:5_000, limit:3, unicodeScalars:true };
const id = n => '10000000-0000-4000-8000-' + String(n).padStart(12, '0');
const session = (n, ...messages) => ({ source:'captured', record:{ id:id(n),
  messages:messages.map(content => ({ role:'user', content })) } });

test('scope budget includes separators and never splits a Unicode scalar', async () => {
  const rows = [1, 2, 3].map(n => session(n, 'postgres ' + '📚'.repeat(3_000)));
  const full = await rankMemoryRecall('postgres', rows, options);
  assert.equal([...full.context].length, options.maxCharacters);
  assert.equal(full.context.isWellFormed(), true);
  for (const hit of full.hits) assert.equal([...hit.snippet].length, 2_200);
  const one = await rankMemoryRecall('postgres', [rows[0]], options);
  const prefix = one.context.indexOf('📚');
  const partial = await rankMemoryRecall('postgres', [rows[0]], { ...options, maxCharacters:prefix + 1 });
  assert.equal(partial.context, one.context.slice(0, prefix) + '📚');
});

test('long records preserve substring matches, normalization, distinct terms and latest tie', async () => {
  const text = 'x'.repeat(32_765) + 'pós' + 'tgres' + 'z'.repeat(32_761) + 'ｂｅｔａ';
  const result = await rankMemoryRecall('postgres postgres post beta', [
    session(1, text), session(2, 'postgres beta', 'skip', 'ignored', 'postgres beta latest')
  ], options);
  assert.deepEqual(result.hits.map(hit => hit.score), [3,3]);
  assert.equal(result.hits[0].snippet.length, 2_200);
  assert.equal(result.hits[1].snippet, '[user] ignored\n\n[user] postgres beta latest');
});

test('bounded ranking checks the grant deadline inside a single long message', async () => {
  let checks = 0;
  const expired = Object.assign(new Error('expired'), { code:'ERR_TIMEOUT' });
  await assert.rejects(rankMemoryRecall('postgres', [session(1, 'y'.repeat(256 * 1024) + 'postgres')], {
    ...options, check:() => { if (++checks === 3) throw expired; }
  }), error => error === expired);
});

test('invalid Unicode and oversized questions stop before policy and reader calls', async () => {
  let accesses = 0;
  const unexpected = () => { ++accesses; return false; };
  const service = new MemoryHarnessService({ root:process.cwd(), policy:unexpected, withRecallGrant:unexpected });
  const auth = { principal_id:id(1), environment_id:id(2), thread_id:id(3), scopes:['context.read'] };
  for (const question of ['p\ud800', '📚'.repeat(2001), 'x'.repeat(100_000)]) {
    await assert.rejects(service.recallScoped(auth, { environment_id:id(2), thread_id:id(3),
      question, include_personal_note:false }), { code:'ERR_INVALID' });
  }
  assert.equal(accesses, 0);
});

test('personal note respects the Unicode character budget even with a split pair at the boundary', async () => {
  const note = '📚'.repeat(3_000);
  const result = await rankMemoryRecall('postgres', [], { ...options, note });
  assert.equal(result.context.isWellFormed(), true);
  assert.equal([...result.context].length, 3_000);
});
