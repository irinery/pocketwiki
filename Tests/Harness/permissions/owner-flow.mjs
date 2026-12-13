import { isDeepStrictEqual } from 'node:util';
import { PermissionsProjection } from '../../../src/harness/permissions/projection.mjs';

const PAGE_BYTES = 4 * 1024 * 1024;
const FRAME_BYTES = 256 * 1024;
const PAGE_SIZE = 100;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const bearerToken = /^[A-Za-z0-9._~+/-]+={0,2}$/;

function requireProof(condition) {
  if (!condition) throw new Error('permissions owner proof failed');
}

async function readStdin() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    requireProof(length <= 8192);
    chunks.push(chunk);
  }
  return JSON.parse(decoder.decode(Buffer.concat(chunks, length)));
}

async function readBody(response, limit) {
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      requireProof(length <= limit);
      chunks.push(value);
    }
    return Buffer.concat(chunks, length);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function readFrame(response) {
  requireProof(response.status === 200 && response.headers.get('content-type')?.split(';')[0] === 'text/event-stream');
  const reader = response.body.getReader();
  const frame = Buffer.alloc(FRAME_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      requireProof(!done);
      const previous = length;
      length += Buffer.from(value.buffer, value.byteOffset, value.byteLength).copy(frame, length);
      const end = frame.subarray(0, length).indexOf('\n\n', Math.max(0, previous - 1));
      if (end !== -1) {
        const [id, data, ...extra] = decoder.decode(frame.subarray(0, end)).split('\n');
        requireProof(/^id: [1-9][0-9]*$/.test(id) && data?.startsWith('data: ') && extra.length === 0);
        const event = JSON.parse(data.slice(6));
        requireProof(Number.isSafeInteger(event?.seq) && id === `id: ${event.seq}`);
        return event;
      }
      requireProof(length < FRAME_BYTES);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function run() {
  const { base_url, environment_id, principal_id, thread_id, bearer, foreign_bearer, nonce } = await readStdin();
  requireProof(typeof base_url === 'string' && /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/?$/.test(base_url));
  const base = new URL(base_url);
  requireProof(typeof nonce === 'string' && /^[0-9a-f]{32}$/.test(nonce));
  requireProof([bearer, foreign_bearer].every((value) => typeof value === 'string' && bearerToken.test(value)) && bearer !== foreign_bearer);
  const scope = Object.freeze({ environment_id, principal_id, thread_id });
  const live = new PermissionsProjection(scope, PAGE_SIZE);
  const snapshot = new URL(`/v1/harness/threads/${thread_id}/snapshot`, base);
  snapshot.search = new URLSearchParams({ module: 'permissions', page_size: String(PAGE_SIZE) });

  const deadline = AbortSignal.timeout(30_000);
  const get = (url, token, accept) => fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept }, signal: deadline, redirect: 'error',
  });
  async function readPage(cursor) {
    const url = new URL(snapshot);
    if (cursor !== undefined) url.searchParams.set('cursor', cursor);
    const response = await get(url, bearer, 'application/json');
    requireProof(response.status === 200 && response.headers.get('content-type')?.split(';')[0] === 'application/json');
    const page = JSON.parse(decoder.decode(await readBody(response, PAGE_BYTES)));
    requireProof(page?.module === 'permissions' && Object.keys(page).length === 2 && Object.hasOwn(page, 'data'));
    return page.data;
  }

  const first = await readPage();
  live.begin(first, scope);
  requireProof(first.requests.length === PAGE_SIZE && first.next_cursor !== undefined && live.read(scope).requests.length === 0);
  const stream = new URL(`/v1/harness/streams/thread/${thread_id}`, base);
  stream.search = new URLSearchParams({ after_seq: String(first.as_of_seq), modules: 'permissions' });
  const event = await readFrame(await get(stream, bearer, 'text/event-stream'));
  const receipt = live.receive(event, scope);
  requireProof(event.seq > first.as_of_seq && receipt === 'buffered' && live.read(scope).requests.length === 0);

  const second = await readPage(first.next_cursor);
  requireProof(second.requests.length === 1 && second.next_cursor === undefined);
  live.append(second, first.next_cursor, scope);
  const frozen = [...first.requests, ...second.requests];
  const pending = frozen.filter((row) => row.status === 'pending');
  const command = pending.find((row) => row.kind === 'command');
  const question = pending.find((row) => row.kind === 'question');
  requireProof(pending.length === 2 && frozen.filter((row) => row.status === 'answered' && row.kind === 'question').length === 99);
  requireProof(command?.action.cwd_relative === '.' &&
    isDeepStrictEqual(command.action.argv, ['printf', '%s', 'fixture-r1-command']));
  const options = [{ id: 'one', label: 'Uma opção' }, { id: 'two', label: 'Outra opção' }];
  requireProof(question?.action.question === 'Escolha <script>ignore</script> literalmente' &&
    isDeepStrictEqual(question.options, options) && isDeepStrictEqual(question.action.options, options));

  const approved = { ...command, status: 'approved', revision: command.revision + 1 };
  requireProof(event.payload.change === 'upsert' && isDeepStrictEqual(event.payload.value, approved));
  const applied = live.read(scope);
  const expected = frozen.map((row) => row.request_id === command.request_id ? approved : row);
  requireProof(applied.seq === event.seq && isDeepStrictEqual(applied.requests, expected));
  const replay = await readFrame(await get(stream, bearer, 'text/event-stream'));
  requireProof(live.receive(replay, scope) === 'duplicate' && isDeepStrictEqual(live.read(scope), applied));

  const fresh = new PermissionsProjection(scope, PAGE_SIZE);
  const freshFirst = await readPage();
  fresh.begin(freshFirst, scope);
  requireProof(freshFirst.requests.length === PAGE_SIZE && freshFirst.next_cursor !== undefined);
  const freshSecond = await readPage(freshFirst.next_cursor);
  requireProof(freshSecond.requests.length === 1 && freshSecond.next_cursor === undefined);
  fresh.append(freshSecond, freshFirst.next_cursor, scope);
  const final = fresh.read(scope);
  requireProof(final.seq >= event.seq && isDeepStrictEqual(final.requests, applied.requests));

  let foreignDenied = 0;
  for (const [url, accept] of [[snapshot, 'application/json'], [stream, 'text/event-stream']]) {
    const response = await get(url, foreign_bearer, accept);
    await response.body?.cancel();
    requireProof(response.status === 403 || response.status === 404);
    foreignDenied++;
  }
  process.stdout.write(JSON.stringify({
    nonce, pages: 2, requests: frozen.length, buffered: 1, applied: 1, duplicates: 1,
    foreign_denied: foreignDenied, hashes: frozen.length, full_question: true, final_match: true,
  }) + '\n');
}

try {
  await run();
} catch {
  process.exitCode = 1;
}
