import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { ComposerGateway, ComposerPolicy } from '../../../src/harness/composer/gateway.mjs';
import { matchLiveObject } from '../../../src/harness/composer/live-object.mjs';
import { composerDeadline, MIME_LIMITS } from '../../../src/harness/composer/service.mjs';
import { LocalCredentialHost } from '../../../src/harness/local-host.mjs';

// Set up the trusted synthetic selection before starting any rename/symlink
// worker. Later requests reuse these two descriptors and never open a path
// to read bytes. The native helper only checks the requested name's identity.
export async function createLiveSelectionFixture(t, { service, identity, root, relativePath }) {
  if (!path.isAbsolute(root) || typeof relativePath !== 'string' || /[\\\0]/.test(relativePath) ||
      relativePath.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new TypeError('Live fixture requires an absolute root and a contained selection name');
  }
  root = path.resolve(root);
  const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let handle, policy, grant;
  t.after(async () => {
    if (grant) policy.revokeObject(grant);
    await Promise.all([handle?.close(), directory.close()]);
  });
  handle = await open(path.join(root, relativePath), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  await composerDeadline().read(signal => matchLiveObject(service.secureReaderPath, directory.fd, handle.fd, relativePath, signal));

  const auth = { ...identity, scopes: ['context.read'] };
  const { principal_id, environment_id, thread_id } = identity;
  let bearer;
  const host = new LocalCredentialHost({ principalId: principal_id, environmentId: environment_id,
    audience: 'pocketwiki.context.v1', grantedScopes: ['context.read'], deliverBearer: async entry => { bearer = entry.bearer; } });
  await host.bootstrap(['context.read'], { threadId: thread_id });
  policy = new ComposerPolicy([{ principal_id, environment_id, thread_id, roots: [{ path: root, fd: directory.fd }] }]);
  const gateway = new ComposerGateway({ service, credentialHost: host, policy });
  const filename = path.posix.basename(relativePath);
  const grantFor = (root, relative_path) => policy.grantLiveObject(auth, {
    root, relative_path, handle, filename, mime: 'text/plain', max_bytes: MIME_LIMITS['text/plain']
  });
  grant = grantFor(root, relativePath);

  return {
    gateway,
    async stage({ root: requestedRoot = root, relative_path: requestedPath = relativePath } = {}) {
      if (requestedRoot === root && requestedPath === relativePath) return gateway.stageLiveGranted({ bearer, thread_id, grant });
      // Negative cases may vary the requested name but keep the same trusted
      // object and basename. A temporary grant is only used for this check.
      const candidate = grantFor(requestedRoot, requestedPath);
      try { return await gateway.stageLiveGranted({ bearer, thread_id, grant: candidate }); }
      finally { policy.revokeObject(candidate); }
    }
  };
}
