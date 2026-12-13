import { validateAgainst } from '../contracts/validate.mjs';
import { ComposerContextService } from './retention.mjs';
import { canonicalJSON, composerDeadline, digest, fail, ownerKey, validateAuth } from './service.mjs';

// Idempotent domain handler called only after Kernel has accepted the command.
// Kernel remains the authority for aggregate revision, receipt and outbox.
export class ComposerCommandService extends ComposerContextService {
  async executeCommand(auth, command, deadline = composerDeadline()) {
    validateAuth(auth);
    const operations = {
      'composer.prepare': () => super.prepare(auth, command.input, deadline)
    };
    if (!validateAgainst('command', command).valid || !Object.hasOwn(operations, command.operation)) fail('ERR_INVALID', 'Comando inválido.');
    if (command.environment_id !== auth.environment_id) fail('ERR_FORBIDDEN', 'Environment divergente.');
    const owner = ownerKey(auth);
    const commandHash = digest(Buffer.from(canonicalJSON({ owner, command }), 'utf8'));
    const existing = this.state.commands.find((record) => record.command_id === command.command_id);
    if (existing) {
      if (existing.owner !== owner) fail('ERR_FORBIDDEN', 'Comando pertence a outra identidade.');
      if (existing.hash !== commandHash) fail('ERR_CONFLICT', 'command_id reutilizado com payload diferente.');
      return { result: structuredClone(existing.result), duplicate: true };
    }
    this.deferPersist = true;
    try {
      const result = await operations[command.operation]();
      this.state.commands.push({ command_id: command.command_id, owner, hash: commandHash, result: structuredClone(result) });
      deadline.checkCommit();
      this.deferPersist = false;
      this._persist();
      return { result, duplicate: false };
    } catch (error) {
      this.deferPersist = false;
      this.state = structuredClone(this.confirmedState);
      throw error;
    }
  }
}
