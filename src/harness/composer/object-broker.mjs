import { ComposerPolicy } from './gateway.mjs';
import { UUID, fail, isPlainObject, ownerKey, validateAuth } from './service.mjs';

const AUDIENCE = 'pocketwiki.context.v1';

// Private in-process host boundary. selectObject must be a trusted picker or
// authenticated host port; no JSON request supplies paths, descriptors or
// identity. It returns a previously opened FileHandle and bounded metadata.
// This class starts no picker, listener or process and changes no capability.
export class ComposerObjectBroker {
  #host;
  #gateway;
  #policy;
  #selectObject;
  constructor({ credentialHost, gateway, policy, selectObject }) {
    if (typeof credentialHost?.authenticate !== 'function' || typeof gateway?.stageGranted !== 'function' || !(policy instanceof ComposerPolicy) || typeof selectObject !== 'function') throw new TypeError('Trusted host, gateway, policy and selector are required');
    this.#host = credentialHost;
    this.#gateway = gateway;
    this.#policy = policy;
    this.#selectObject = selectObject;
  }
  #authenticate(bearer, thread_id) {
    if (!UUID.test(thread_id ?? '')) fail('ERR_INVALID', 'thread_id inválido.');
    let identity;
    try { identity = this.#host.authenticate(bearer, { audience: AUDIENCE, scope: 'context.read', threadId: thread_id }); }
    catch { fail('ERR_FORBIDDEN', 'Credencial inválida.'); }
    validateAuth(identity);
    if (identity.thread_id !== thread_id) fail('ERR_FORBIDDEN', 'Credencial sem thread vinculada.');
    this.#policy.authorize(identity);
    return identity;
  }
  async selectAndStage(input) {
    return this.#withSelection(input, (bearer, thread_id, grant) => this.#gateway.stageGranted({ bearer, thread_id, grant }));
  }
  // The host displays the returned bytes and obtains an explicit acceptance
  // before passing preview_id and sha256 to confirmUpload. No file is staged
  // during selection, and the accepted snapshot is independent of the file.
  async selectAndPreview(input) {
    return this.#withSelection(input, async (bearer, thread_id, grant, identity) => {
      const captured = await this.#policy.captureObject(identity, grant);
      const current = this.#authenticate(bearer, thread_id);
      if (ownerKey(current) !== ownerKey(identity)) fail('ERR_FORBIDDEN', 'Identidade alterada.');
      this.#policy.assertObject(current, grant);
      return this.#gateway.previewUpload({ bearer, thread_id, input: {
        filename: captured.filename, mime: captured.mime, content_base64: captured.bytes.toString('base64')
      } });
    });
  }
  async #withSelection(input, useGrant) {
    if (!isPlainObject(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'bearer') || !Object.hasOwn(input, 'thread_id')) fail('ERR_INVALID', 'Entrada de seleção inválida.');
    const { bearer, thread_id } = input;
    const initial = this.#authenticate(bearer, thread_id);
    const selected = await this.#selectObject(Object.freeze({ principal_id: initial.principal_id, environment_id: initial.environment_id, thread_id }));
    const current = this.#authenticate(bearer, thread_id);
    if (ownerKey(current) !== ownerKey(initial)) fail('ERR_FORBIDDEN', 'Identidade alterada.');
    const fields = ['handle', 'filename', 'mime', 'max_bytes'];
    if (!isPlainObject(selected) || Object.keys(selected).length !== fields.length || fields.some((field) => !Object.hasOwn(selected, field))) fail('ERR_UNAVAILABLE', 'Seleção indisponível.');
    const grant = this.#policy.grantObject(current, selected);
    try { return await useGrant(bearer, thread_id, grant, current); }
    finally { this.#policy.revokeObject(grant); }
  }
}
