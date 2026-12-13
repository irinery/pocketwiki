import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Built from the pinned MiddlewareAuth revision for the hosted arm64 Mac.
export const darwinBridgeSHA256 = '2984245aefc3da494f3e6951a051bf60df4158b5d7ea0c7ebe81234ad5359ada';

const registry = 'docs/rfcs/new-harness';
const sha = /^[a-f0-9]{40}$/;

export async function readDependencyPins(wiki, stage) {
  if (stage !== 'E2') {
    const text = await readFile(path.join(wiki, registry, 'nhtest-base-shas.md'), 'utf8');
    const pins = {
      pocketkernel: historicalPin(text, 'PocketKernel'),
      middlewareauth: historicalPin(text, 'MiddlewareAuth')
    };
    if (!pins.pocketkernel || !pins.middlewareauth) throw new Error('registro de bases NH-TEST incompleto');
    return pins;
  }

  const filename = path.join(wiki, registry, 'e2-dependency-pins.json');
  let pins;
  try {
    if (!(await lstat(filename)).isFile()) throw new Error('registro de pins E2 inválido');
    pins = JSON.parse(await readFile(filename, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('registro de pins E2 ausente: e2-dependency-pins.json');
    if (error instanceof SyntaxError) throw new Error('registro de pins E2 inválido');
    throw error;
  }
  if (!pins || typeof pins.pocketkernel !== 'string' || typeof pins.middlewareauth !== 'string' ||
      !sha.test(pins.pocketkernel) || !sha.test(pins.middlewareauth) || Object.keys(pins).length !== 2) {
    throw new Error('registro de pins E2 inválido');
  }
  try {
    execFileSync('git', ['-C', wiki, 'ls-files', '--error-unmatch', '--', path.relative(wiki, filename)], { stdio: 'ignore' });
  } catch {
    throw new Error('registro de pins E2 precisa estar versionado');
  }
  return pins;
}

export function historicalPin(text, name) {
  return text.match(new RegExp(name + ': \\x60([a-f0-9]{40})\\x60'))?.[1];
}
