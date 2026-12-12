import path from 'node:path';
import { matchLiveObject } from './live-object.mjs';
import { randomUUID } from 'node:crypto';
import { fstatSync } from 'node:fs';
import { validateAgainst, validateOperationInput } from '../contracts/validate.mjs';
import { UUID, STAGING_TTL_MS, MIME_LIMITS, ComposerError, composerDeadline, canonicalJSON, digest, fail, isPlainObject, ownerKey, validateAuth, validateString, validateStageInput } from './service.mjs';

const AUDIENCE = 'pocketwiki.context.v1';
const boundPolicies = new WeakMap();

// Grants are installed by the trusted host, never supplied in a request.
export class ComposerPolicy {
  #grants;
  #objects = new WeakMap();
  #live = new Map();
  constructor(grants) {
    if (!Array.isArray(grants)) throw new TypeError('Explicit grants are required');
    this.#grants = grants.map((grant) => {
      if (!UUID.test(grant?.principal_id ?? '') || !UUID.test(grant?.environment_id ?? '') || !UUID.test(grant?.thread_id ?? '') || !Array.isArray(grant.roots) || grant.roots.some((root) => !root || typeof root.path !== 'string' || !path.isAbsolute(root.path) || !Number.isInteger(root.fd) || root.fd < 0 || !fstatSync(root.fd).isDirectory())) throw new TypeError('Invalid composer grant');
      return Object.freeze({ principal_id: grant.principal_id, environment_id: grant.environment_id, thread_id: grant.thread_id, roots: Object.freeze(grant.roots.map((root) => { const stat = fstatSync(root.fd, { bigint: true }); return Object.freeze({ path: path.resolve(root.path), fd: root.fd, dev: stat.dev, ino: stat.ino }); })) });
    });
  }
  #grant(auth) { return this.#grants.find((grant) => grant.principal_id === auth.principal_id && grant.environment_id === auth.environment_id && grant.thread_id === auth.thread_id); }
  authorize(auth) { if (!this.#grant(auth)) fail('ERR_FORBIDDEN', 'Thread não concedida.'); }
  // Only a trusted host can pass a previously selected, open FileHandle here.
  // The returned object is an in-process capability, never a wire identifier.
  grantObject(auth, { handle, filename, mime, max_bytes } = {}) {
    validateAuth(auth);
    this.authorize(auth);
    if (!handle || typeof handle !== 'object' || typeof handle.read !== 'function' || typeof handle.stat !== 'function' || !Number.isInteger(handle.fd) || handle.fd < 0) fail('ERR_FORBIDDEN', 'Descritor concedido indisponível.');
    validateString(filename, 1, 255, 'Nome do arquivo');
    if (filename === '.' || filename === '..' || /[\\/\u0000-\u001f\u007f]/.test(filename) || path.basename(filename) !== filename) fail('ERR_INVALID', 'O nome precisa ser um basename simples.');
    if (!Object.hasOwn(MIME_LIMITS, mime) || !Number.isSafeInteger(max_bytes) || max_bytes < 0 || max_bytes > MIME_LIMITS[mime]) fail('ERR_INVALID', 'Limite ou MIME inválido.');
    let stat;
    try { stat = fstatSync(handle.fd, { bigint: true }); } catch { fail('ERR_FORBIDDEN', 'Descritor concedido indisponível.'); }
    if (!stat.isFile() || stat.size > BigInt(max_bytes)) fail('ERR_FORBIDDEN', 'Objeto fora da concessão.');
    const token = Object.freeze(Object.create(null));
    this.#objects.set(token, { owner: ownerKey(auth), handle, fd: handle.fd, dev: stat.dev, ino: stat.ino, filename, mime, max_bytes });
    return token;
  }
  // Host only. The selection owner retains both handles and must revoke the
  // grant when the source is closed. No pathname supplied over HTTP is used.
  grantLiveObject(auth, { root, relative_path, ...object }) {
    this.rootHandle(auth, root);
    if (typeof relative_path !== 'string' || path.basename(relative_path) !== object.filename) fail('ERR_INVALID', 'Nome da fonte divergente.');
    const token = this.grantObject(auth, object);
    const grant = this.#objects.get(token);
    const release = () => this.revokeObject(token);
    const timer = setTimeout(release, STAGING_TTL_MS);
    timer.unref();
    grant.handle.once?.('close', release);
    grant.live = { id: randomUUID(), root, relative_path, timer, release };
    this.#live.set(grant.live.id, token);
    return token;
  }
  revokeObject(token) {
    const grant = this.#objects.get(token);
    if (grant?.live) {
      clearTimeout(grant.live.timer);
      grant.handle.off?.('close', grant.live.release);
      this.#live.delete(grant.live.id);
    }
    this.#objects.delete(token);
  }
  async readLive(auth, id, helper, deadline) {
    const token = this.#live.get(id);
    if (!token) fail('ERR_CONTEXT_STALE', 'Seleção expirada. Selecione o arquivo novamente.');
    return this.captureLive(auth, token, helper, deadline);
  }
  async captureLive(auth, token, helper, deadline) {
    this.assertObject(auth, token);
    const grant = this.#objects.get(token);
    if (!grant.live) fail('ERR_FORBIDDEN', 'Fonte sem autorização para leitura ao vivo.');
    const { id, root, relative_path } = grant.live;
    const check = () => deadline.read(signal => matchLiveObject(helper, this.rootHandle(auth, root), grant.fd, relative_path, signal));
    await check();
    const captured = await this.captureObject(auth, token, deadline);
    await check();
    this.assertObject(auth, token);
    deadline.guardCommit(() => {
      this.assertObject(auth, token);
      this.rootHandle(auth, root);
    });
    return { ...captured, id };
  }
  assertObject(auth, token) {
    validateAuth(auth);
    this.authorize(auth);
    const grant = token && typeof token === 'object' ? this.#objects.get(token) : null;
    if (!grant || grant.owner !== ownerKey(auth) || grant.handle.fd !== grant.fd) fail('ERR_FORBIDDEN', 'Objeto não concedido.');
  }
  async captureObject(auth, token, deadline = composerDeadline()) {
    validateAuth(auth);
    this.authorize(auth);
    const grant = token && typeof token === 'object' ? this.#objects.get(token) : null;
    if (!grant || grant.owner !== ownerKey(auth)) fail('ERR_FORBIDDEN', 'Objeto não concedido.');
    const check = () => {
      validateAuth(auth);
      this.authorize(auth);
      if (this.#objects.get(token) !== grant || grant.owner !== ownerKey(auth) || grant.handle.fd !== grant.fd) fail('ERR_FORBIDDEN', 'Concessão de objeto indisponível.');
    };
    let before, after, bytes;
    try {
      check();
      before = await deadline.read(() => grant.handle.stat({ bigint: true }));
      check();
      if (!before.isFile() || before.dev !== grant.dev || before.ino !== grant.ino || before.size > BigInt(grant.max_bytes)) fail('ERR_CONTEXT_STALE', 'Objeto concedido mudou.');
      const buffer = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await deadline.read(() => grant.handle.read(buffer, offset, buffer.length - offset, offset));
        check();
        if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > buffer.length - offset) fail('ERR_CONTEXT_STALE', 'Leitura inválida do objeto.');
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      after = await deadline.read(() => grant.handle.stat({ bigint: true }));
      check();
      if (grant.handle.fd !== grant.fd || !after.isFile() || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || offset !== Number(after.size) || offset > grant.max_bytes) fail('ERR_CONTEXT_STALE', 'Objeto concedido mudou durante a captura.');
      bytes = buffer.subarray(0, offset);
    } catch (error) {
      if (error instanceof ComposerError) throw error;
      fail('ERR_CONTEXT_STALE', 'Não foi possível capturar o objeto concedido.');
    }
    return { filename: grant.filename, mime: grant.mime, bytes };
  }
  rootHandle(auth, root) {
    this.authorize(auth);
    const grant = this.#grant(auth).roots.find((item) => item.path === root);
    if (!grant) fail('ERR_FORBIDDEN', 'Root não concedido.');
    try {
      const stat = fstatSync(grant.fd, { bigint: true });
      if (!stat.isDirectory() || stat.dev !== grant.dev || stat.ino !== grant.ino) fail('ERR_FORBIDDEN', 'Concessão de root alterada.');
    } catch { fail('ERR_FORBIDDEN', 'Concessão de root indisponível.'); }
    return grant.fd;
  }
}

// This boundary verifies E1's local bearer. Mutations still require the E1
// command ledger at the host; this class is not an HTTP command dispatcher.
export class ComposerGateway {
  #service;
  #host;
  #policy;
  #verifyAccepted;
  #pendingUpload = null;
  #pendingTimer = null;
  constructor({ service, credentialHost, policy, verifyAccepted = null }) {
    if (!service || typeof credentialHost?.authenticate !== 'function' || !(policy instanceof ComposerPolicy)) throw new TypeError('Composer service, credential host and policy are required');
    const existing = boundPolicies.get(service);
    if (existing && existing !== policy) throw new TypeError('Service is already bound to a different policy');
    boundPolicies.set(service, policy);
    this.#service = service;
    this.#host = credentialHost;
    this.#policy = policy;
    if (verifyAccepted !== null && typeof verifyAccepted !== 'function') throw new TypeError('Receipt verifier must be a function');
    this.#verifyAccepted = verifyAccepted;
    service.readLiveObject = (auth, id, deadline) => policy.readLive(auth, id, service.secureReaderPath, deadline);
    service.rootHandleFor = (auth, root) => policy.rootHandle(auth, root);
  }
  #authenticate(bearer, thread_id) {
    if (!UUID.test(thread_id ?? '')) fail('ERR_INVALID', 'thread_id inválido.');
    let identity;
    try { identity = this.#host.authenticate(bearer, { audience: AUDIENCE, scope: 'context.read', threadId: thread_id }); }
    catch { fail('ERR_FORBIDDEN', 'Credencial inválida.'); }
    if (identity.thread_id !== thread_id) fail('ERR_FORBIDDEN', 'Credencial sem thread vinculada.');
    this.#policy.authorize(identity);
    return identity;
  }
  #recheck(bearer, thread_id, identity) {
    if (ownerKey(this.#authenticate(bearer, thread_id)) !== ownerKey(identity)) fail('ERR_FORBIDDEN', 'Identidade alterada.');
  }
  // verifyAccepted is a trusted Kernel port; it receives no client payload and
  // returns authoritative receipt metadata for this identity and command ID.
  async executeAccepted({ bearer, thread_id, command }) {
    const identity = this.#authenticate(bearer, thread_id);
    if (!validateAgainst('command', command).valid || command.operation !== 'composer.prepare') fail('ERR_INVALID', 'Comando inválido.');
    if (command.environment_id !== identity.environment_id || command.input.thread_id !== thread_id) fail('ERR_FORBIDDEN', 'Identidade do comando divergente.');
    if (!this.#verifyAccepted) fail('ERR_UNAVAILABLE', 'Verificador de receipt indisponível.');
    command = structuredClone(command);
    const deadline = composerDeadline(() => this.#recheck(bearer, thread_id, identity));
    let receipt;
    try {
      const query = Object.freeze({ principal_id: identity.principal_id, environment_id: identity.environment_id, thread_id, command_id: command.command_id });
      receipt = await deadline.read(signal => this.#verifyAccepted(query, { signal }));
    } catch (error) {
      if (error instanceof ComposerError && ['ERR_TIMEOUT', 'ERR_FORBIDDEN'].includes(error.code)) throw error;
      fail('ERR_UNAVAILABLE', 'Verificação de receipt indisponível.');
    }
    const fields = ['receipt_id', 'command_id', 'principal_id', 'environment_id', 'thread_id', 'operation', 'command_sha256', 'state'];
    const expectedHash = digest(Buffer.from(canonicalJSON(command), 'utf8'));
    if (!isPlainObject(receipt) || Object.keys(receipt).length !== fields.length || fields.some((field) => !Object.hasOwn(receipt, field)) || !UUID.test(receipt.receipt_id ?? '') || receipt.command_id !== command.command_id || receipt.principal_id !== identity.principal_id || receipt.environment_id !== identity.environment_id || receipt.thread_id !== thread_id || receipt.operation !== command.operation || receipt.command_sha256 !== expectedHash || !['accepted', 'pending'].includes(receipt.state)) fail('ERR_FORBIDDEN', 'Receipt não autoriza esta intenção.');
    const result = await this.#service.executeCommand(identity, command, deadline);
    this.#recheck(bearer, thread_id, identity);
    return result;
  }
  // Picker methods are private host ports, not registered wire operations.
  async previewFile({ bearer, thread_id, root, relative_path, kind }) {
    const identity = this.#authenticate(bearer, thread_id);
    const result = await this.#service.previewFile(identity, { root, relative_path, kind });
    this.#recheck(bearer, thread_id, identity);
    return result;
  }
  // Private host port: grant is an in-process capability, never JSON input.
  async stageLiveGranted({ bearer, thread_id, grant }) {
    const identity = this.#authenticate(bearer, thread_id);
    const deadline = composerDeadline(() => this.#recheck(bearer, thread_id, identity));
    const source = await this.#policy.captureLive(identity, grant, this.#service.secureReaderPath, deadline);
    deadline.check();
    this.#policy.assertObject(identity, grant);
    const content_base64 = source.bytes.toString('base64');
    const staged = await this.#service.stage(identity, {
      thread_id, filename: source.filename, mime: source.mime, content_base64
    }, source.id, deadline);
    this.#recheck(bearer, thread_id, identity);
    this.#policy.assertObject(identity, grant);
    return { reference: staged.reference, preview: { mime: source.mime, content_base64, trust: 'untrusted_content' } };
  }
  async stageGranted({ bearer, thread_id, grant }) {
    const identity = this.#authenticate(bearer, thread_id);
    const deadline = composerDeadline(() => this.#recheck(bearer, thread_id, identity));
    const captured = await this.#policy.captureObject(identity, grant, deadline);
    const current = this.#authenticate(bearer, thread_id);
    if (ownerKey(current) !== ownerKey(identity)) fail('ERR_FORBIDDEN', 'Identidade alterada.');
    this.#policy.assertObject(current, grant);
    const content_base64 = captured.bytes.toString('base64');
    deadline.guardCommit(() => this.#policy.assertObject(identity, grant));
    const staged = await this.#service.stage(identity, { thread_id, filename: captured.filename, mime: captured.mime, content_base64 }, undefined, deadline);
    const publication = this.#authenticate(bearer, thread_id);
    if (ownerKey(publication) !== ownerKey(identity)) fail('ERR_FORBIDDEN', 'Identidade alterada.');
    this.#policy.assertObject(publication, grant);
    return { reference: staged.reference, preview: { mime: captured.mime, content_base64, trust: 'untrusted_content' } };
  }
  // Experimental private port: previews are process-local, bounded to one
  // pending upload, and become durable only after explicit confirmation.
  async previewUpload({ bearer, thread_id, input }) {
    const identity = this.#authenticate(bearer, thread_id);
    if (!isPlainObject(input) || Object.keys(input).length !== 3 ||
        !['filename', 'mime', 'content_base64'].every((key) => Object.hasOwn(input, key))) fail('ERR_INVALID', 'Upload inválido.');
    const stageInput = { thread_id, filename: input.filename, mime: input.mime, content_base64: input.content_base64 };
    if (!validateOperationInput('composer.stage', stageInput).valid) fail('ERR_INVALID', 'Upload inválido.');
    const { bytes } = validateStageInput(identity, stageInput);
    const owner = ownerKey(identity);
    const now = Date.now();
    if (this.#pendingUpload && this.#pendingUpload.expires > now && this.#pendingUpload.owner !== owner) fail('ERR_BUDGET', 'Outra prévia está pendente.');
    const ticket = randomUUID();
    const sha256 = digest(bytes);
    clearTimeout(this.#pendingTimer);
    this.#pendingUpload = { owner, ticket, credential: digest(Buffer.from(bearer)), stageInput, sha256, expires: now + 600_000 };
    this.#pendingTimer = setTimeout(() => { if (this.#pendingUpload?.ticket === ticket) this.#pendingUpload = null; }, 600_000);
    this.#pendingTimer.unref();
    return { preview_id: ticket, preview: { filename: input.filename, mime: input.mime,
      content_base64: input.content_base64, sha256, trust: 'untrusted_content' } };
  }
  async confirmUpload({ bearer, thread_id, input }) {
    const identity = this.#authenticate(bearer, thread_id);
    if (!isPlainObject(input) || Object.keys(input).length !== 2 || !UUID.test(input.preview_id ?? '') ||
        typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.sha256)) fail('ERR_INVALID', 'Confirmação inválida.');
    const pending = this.#pendingUpload;
    if (!pending || pending.owner !== ownerKey(identity) || pending.ticket !== input.preview_id ||
        pending.credential !== digest(Buffer.from(bearer)) || pending.sha256 !== input.sha256 || pending.expires <= Date.now()) fail('ERR_CONTEXT_STALE', 'Prévia indisponível ou alterada.');
    this.#pendingUpload = null;
    clearTimeout(this.#pendingTimer);
    this.#pendingTimer = null;
    const deadline = composerDeadline(() => this.#recheck(bearer, thread_id, identity));
    deadline.guardCommit(() => {
      if (pending.expires <= Date.now()) fail('ERR_CONTEXT_STALE', 'Prévia expirada.');
    });
    const result = await this.#service.stage(identity, pending.stageInput, undefined, deadline);
    this.#recheck(bearer, thread_id, identity);
    return result;
  }
  async previewQuote({ bearer, thread_id, root, relative_path, start_byte, end_byte }) {
    const identity = this.#authenticate(bearer, thread_id);
    const result = await this.#service.previewQuote(identity, { root, relative_path, start_byte, end_byte });
    this.#recheck(bearer, thread_id, identity);
    return result;
  }
  async readQuote({ bearer, thread_id, reference_id }) {
    const identity = this.#authenticate(bearer, thread_id);
    const result = await this.#service.readQuote(identity, reference_id);
    this.#recheck(bearer, thread_id, identity);
    return result;
  }
  async snapshot({ bearer, thread_id, cursor, page_size }) {
    const identity = this.#authenticate(bearer, thread_id);
    const result = await this.#service.snapshot(identity, { cursor, page_size });
    this.#recheck(bearer, thread_id, identity);
    return result;
  }
  async eventsSince({ bearer, thread_id, after_seq }) {
    const identity = this.#authenticate(bearer, thread_id);
    const result = await this.#service.eventsSince(identity, after_seq);
    this.#recheck(bearer, thread_id, identity);
    return result;
  }
  async callLocal({ bearer, thread_id, operation, input }) {
    const identity = this.#authenticate(bearer, thread_id);
    const operations = {
      'composer.stage': () => this.#service.stage(identity, input),
      'composer.draft.save': () => this.#service.saveDraft(identity, input.draft),
      'composer.pin': () => this.#service.pin(identity, input),
      'composer.resolve': () => this.#service.resolve({ ...identity, delegated_identity: identity }, input)
    };
    if (!Object.hasOwn(operations, operation) || !validateOperationInput(operation, input).valid) fail('ERR_INVALID', 'Operação local inválida.');
    const result = await operations[operation]();
    this.#recheck(bearer, thread_id, identity);
    return result;
  }
}
