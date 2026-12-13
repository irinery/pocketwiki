import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdtemp, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

let compiledReader;

async function compileReader() {
  const directory = await mkdtemp(path.join(tmpdir(), 'pocketwiki-memory-reader-'));
  const executable = path.join(directory, 'reader');
  const source = fileURLToPath(new URL('../../../src/harness/memory/trusted-session-reader.c', import.meta.url));
  await promisify(execFile)('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', source, '-o', executable]);
  return executable;
}

export function fixtureReaderBinary() { return compiledReader ??= compileReader(); }

// Test-only port for isolated fixture roots. Tests finish all writes before granting recall.
export function fixtureRecallGrant(root) {
  return { withRecallGrant:async (_request, useGrant) => {
    const readerPath = await fixtureReaderBinary();
    const handle = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { return await useGrant({ rootFd:handle.fd, readerPath }); }
    finally { await handle.close(); }
  } };
}
