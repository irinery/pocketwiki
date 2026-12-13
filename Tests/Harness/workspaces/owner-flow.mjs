import { isDeepStrictEqual } from 'node:util';
import { WorkspacesProjection } from '../../../src/harness/workspaces/projection.mjs';

const PAGE_BYTES = 4 * 1024 * 1024 + Buffer.byteLength('{"module":"workspaces","data":}\n');
const FRAME_BYTES = 256 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const bearerToken = /^[A-Za-z0-9._~+/-]+={0,2}$/;
const initialSettings = { permission_mode: 'supervised', base_branch: 'main', origin: 'builtin' };
const updatedSettings = { permission_mode: 'edits', base_branch: 'fixture-base', origin: 'environment' };

function requireProof(condition) {
  if (!condition) throw new Error('workspaces owner proof failed');
}

async function readBounded(source, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of source) {
    total += chunk.byteLength;
    requireProof(total <= limit);
    chunks.push(chunk);
  }
  return decoder.decode(Buffer.concat(chunks, total));
}

async function readFrame(response) {
  requireProof(response.status === 200 && response.headers.get('content-type')?.split(';')[0] === 'text/event-stream' &&
    response.headers.get('cache-control') === 'no-store');
  // The fixture adapter returns exactly one committed frame then EOF.
  const [id, data, blank, end, ...extra] = (await readBounded(response.body, FRAME_BYTES)).split('\n');
  requireProof(/^id: [1-9][0-9]*$/.test(id) && data?.startsWith('data: ') && blank === '' && end === '' && extra.length === 0);
  const event = JSON.parse(data.slice(6));
  requireProof(Number.isSafeInteger(event?.seq) && id === `id: ${event.seq}`);
  return event;
}

async function run() {
  const { base_url, environment_id, principal_id, bearer, foreign_bearer, nonce } =
    JSON.parse(await readBounded(process.stdin, 8192));
  requireProof(typeof base_url === 'string' && /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/?$/.test(base_url));
  requireProof(typeof nonce === 'string' && /^[0-9a-f]{32}$/.test(nonce));
  requireProof([bearer, foreign_bearer].every((value) => typeof value === 'string' && bearerToken.test(value)) && bearer !== foreign_bearer);
  const base = new URL(base_url);
  const scope = Object.freeze({ environment_id, principal_id });
  const live = new WorkspacesProjection(scope, 1);
  const snapshot = new URL(`/v1/harness/environments/${environment_id}/snapshot`, base);
  snapshot.search = new URLSearchParams({ module: 'workspaces', page_size: '1' });

  const deadline = AbortSignal.timeout(30_000);
  const get = (url, token, accept) => fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept }, signal: deadline, redirect: 'error',
  });
  async function readPage(cursor) {
    const url = new URL(snapshot);
    if (cursor !== undefined) url.searchParams.set('cursor', cursor);
    const response = await get(url, bearer, 'application/json');
    requireProof(response.status === 200 && response.headers.get('content-type')?.split(';')[0] === 'application/json');
    const page = JSON.parse(await readBounded(response.body, PAGE_BYTES));
    requireProof(page?.module === 'workspaces' && Object.keys(page).length === 2 && Object.hasOwn(page, 'data'));
    return page.data;
  }
  const isHidden = ({ settings, leases, projects, seq }) => settings === null && leases.length === 0 && projects.length === 0 && seq === 0;

  async function finish(projection, first, expectedSettings) {
    const [lease] = first.leases;
    requireProof(first.projects.length === 0 && first.leases.length === 1 && first.next_cursor !== undefined &&
      isDeepStrictEqual(first.settings, expectedSettings) &&
      lease.mode === 'project' && lease.state === 'active' && lease.relative_location === 'repo' &&
      !Object.hasOwn(lease, 'base_sha') && !Object.hasOwn(lease, 'branch'));

    const second = await readPage(first.next_cursor);
    requireProof(second.projects.length === 1 && second.leases.length === 0 && second.next_cursor !== undefined &&
      isDeepStrictEqual(second.settings, expectedSettings));
    projection.append(second, first.next_cursor, scope);
    const third = await readPage(second.next_cursor);
    requireProof(third.projects.length === 1 && third.leases.length === 0 && third.next_cursor === undefined &&
      isDeepStrictEqual(third.settings, expectedSettings));
    projection.append(third, second.next_cursor, scope);
    const projects = [...second.projects, ...third.projects];
    requireProof(projects.filter((project) => project.root_relative === lease.relative_location).length === 1);
    return { pages: 3, projects, leases: [lease] };
  }

  const first = await readPage();
  live.begin(first, scope);
  requireProof(isHidden(live.read(scope)));
  const stream = new URL(`/v1/harness/streams/environment/${environment_id}`, base);
  stream.search = new URLSearchParams({ after_seq: String(first.as_of_seq), modules: 'workspaces' });
  const event = await readFrame(await get(stream, bearer, 'text/event-stream'));
  requireProof(event.seq > first.as_of_seq && event.payload?.entity_type === 'WorkspaceSettings' &&
    event.payload.change === 'upsert' && event.payload.entity_key === JSON.stringify([environment_id, null]) &&
    isDeepStrictEqual(event.payload.value, updatedSettings) && live.receive(event, scope) === 'buffered' &&
    isHidden(live.read(scope)));

  const { pages, projects, leases } = await finish(live, first, initialSettings);
  const applied = live.read(scope);
  requireProof(isDeepStrictEqual(applied, {
    as_of_seq: first.as_of_seq, revision: first.revision, seq: event.seq, projects, leases, settings: updatedSettings,
  }));
  const replay = await readFrame(await get(stream, bearer, 'text/event-stream'));
  requireProof(live.receive(replay, scope) === 'duplicate' && isDeepStrictEqual(live.read(scope), applied));

  const fresh = new WorkspacesProjection(scope, 1);
  const freshFirst = await readPage();
  fresh.begin(freshFirst, scope);
  await finish(fresh, freshFirst, updatedSettings);
  const final = fresh.read(scope);
  requireProof(final.as_of_seq === event.seq && final.seq === event.seq && final.revision > applied.revision &&
    isDeepStrictEqual({ projects: final.projects, leases: final.leases, settings: final.settings },
      { projects: applied.projects, leases: applied.leases, settings: applied.settings }));

  let foreignDenied = 0;
  for (const [url, accept] of [[snapshot, 'application/json'], [stream, 'text/event-stream']]) {
    const response = await get(url, foreign_bearer, accept);
    requireProof(response.status === 403 && await readBounded(response.body, 1024) === 'forbidden\n');
    foreignDenied++;
  }
  process.stdout.write(JSON.stringify({
    nonce, pages, projects: projects.length, leases: final.leases.length, buffered: 1,
    applied: 1, duplicates: 1, foreign_denied: foreignDenied, final_match: true,
  }) + '\n');
}

try {
  await run();
} catch {
  process.exitCode = 1;
}
