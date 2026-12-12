import { spawn } from 'node:child_process';
import path from 'node:path';
import { ComposerError, fail, validateString } from './service.mjs';

// FD 3 is the authorized directory and FD 4 is the separately authorized
// object. The helper only attests their relationship. It never returns bytes
// read by path. Paths and credentials are absent from the process arguments.
export function matchLiveObject(helper, rootFD, fileFD, relativePath, signal) {
  if (!path.isAbsolute(helper ?? '') || ![rootFD, fileFD].every(fd => Number.isSafeInteger(fd) && fd >= 3)) {
    fail('ERR_UNAVAILABLE', 'Leitor de objeto indisponível.');
  }
  validateString(relativePath, 1, 4096, 'Caminho relativo');
  if (/[\\\0]/.test(relativePath) || relativePath.split('/').some(p => !p || p === '.' || p === '..')) {
    fail('ERR_PATH_ESCAPE', 'Caminho inválido.');
  }
  const unavailable = () => new ComposerError('ERR_UNAVAILABLE', 'Verificação de objeto indisponível.');
  return new Promise((resolve, reject) => {
    const child = spawn(helper, ['--match-object'], {
      env: {}, stdio: ['pipe', 'pipe', 'ignore', rootFD, fileFD], signal, killSignal: 'SIGKILL'
    });
    let answer = '';
    child.on('error', () => reject(unavailable()));
    child.stdin.on('error', () => reject(unavailable()));
    child.stdout.on('error', () => reject(unavailable()));
    child.stdout.on('data', chunk => {
      if (answer.length + chunk.length > 6) { child.kill('SIGKILL'); reject(unavailable()); }
      else answer += chunk.toString('latin1');
    });
    child.once('close', code => {
      if (code === 0 && answer === 'match\n') resolve();
      else if (code === 10) reject(new ComposerError('ERR_PATH_ESCAPE', 'Origem fora da concessão.'));
      else if (code === 12) reject(new ComposerError('ERR_CONTEXT_STALE', 'Origem alterada.'));
      else reject(unavailable());
    });
    child.stdin.end(relativePath);
  });
}
