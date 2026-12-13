import path from 'node:path';
import { fail, validateAuth } from './service.mjs';

function validateRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value, 'utf8') > 4096 || value.includes('\0') || value.includes('\\') || path.posix.isAbsolute(value)) {
    fail('ERR_INVALID', 'Caminho de wiki inválido.');
  }
  const normalized = path.posix.normalize(value);
  if (normalized !== value || value.split('/').some((part) => part === '..' || part.startsWith('.'))) {
    fail('ERR_INVALID', 'Caminho de wiki inválido.');
  }
  return normalized;
}

// Adapts PocketWikiServedSource.files to the Composer port. The trusted host
// callback adds loaded_in_memory only when it returns its active file cache;
// this adapter never opens paths or infers authority from a presentation label.
export function createComposerWikiSource({ snapshotFor }) {
  if (typeof snapshotFor !== 'function') throw new TypeError('Wiki snapshot provider is required');
  return Object.freeze({
    async readFile(auth, requestedPath, { signal } = {}) {
      validateAuth(auth);
      const relativePath = validateRelativePath(requestedPath);
      let snapshot;
      try { snapshot = await snapshotFor(structuredClone(auth), { signal }); }
      catch { fail('ERR_UNAVAILABLE', 'Snapshot da wiki indisponível.'); }
      if (snapshot?.loaded_in_memory !== true || !snapshot.available || !Array.isArray(snapshot.files)) fail('ERR_UNAVAILABLE', 'A origem não é um snapshot carregado pelo host.');
      const matches = snapshot.files.filter((file) => file?.path === relativePath && typeof file.content === 'string');
      if (matches.length !== 1) fail('ERR_CONTEXT_STALE', 'Página ausente ou ambígua no snapshot.');
      const file = matches[0];
      const extension = path.posix.extname(relativePath).toLowerCase();
      const mime = extension === '.md' ? 'text/markdown' : extension === '.txt' ? 'text/plain' : null;
      if (!mime) fail('ERR_UNSUPPORTED', 'Formato de página não aceito.');
      return { bytes: Buffer.from(file.content, 'utf8'), mime, relative_path: relativePath };
    }
  });
}
