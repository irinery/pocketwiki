import { createHash } from 'node:crypto';
import { validateAgainst } from '../contracts/validate.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
const FRAME_BYTES = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuid = (value) => typeof value === 'string' && UUID.test(value);
const bytes = Buffer.byteLength;

function canonical(value) {
  if (typeof value === 'string' && !value.isWellFormed()) throw new Error('invalid workspaces Unicode');
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function relative(path) {
  return !/[\\\x00-\x1f\x7f]/u.test(path) &&
    (path === '.' || path.split('/').every((part) => part && part !== '.' && part !== '..'));
}

function inEnvironment(collection, value, environment) {
  if (collection === 'projects') return value.environment_id === environment && relative(value.root_relative);
  return uuid(value.workspace_id) && uuid(value.thread_id) && relative(value.relative_location);
}

function eventChange(event, environment) {
  const { entity_type: kind, entity_key: key, change, value } = event.payload;
  const decoded = JSON.parse(key);
  if (kind === 'WorkspaceSettings') {
    if (!Array.isArray(decoded) || decoded.length !== 2 || decoded[0] !== environment ||
        !(decoded[1] === null || uuid(decoded[1])) || JSON.stringify(decoded) !== key) {
      throw new Error('invalid workspaces settings key');
    }
    if (decoded[1] !== null) return undefined; // Project overrides do not change the environment singleton.
    if (change === 'upsert' && value.origin === 'project') throw new Error('invalid environment settings');
    return { collection: 'settings', value };
  }
  const collection = kind === 'ProjectRecord' ? 'projects' : 'leases';
  const field = collection === 'projects' ? 'project_id' : 'lease_id';
  if (!uuid(decoded) || JSON.stringify(decoded) !== key ||
      (change === 'upsert' && (value[field] !== decoded || !inEnvironment(collection, value, environment)))) {
    throw new Error('invalid workspaces entity');
  }
  return { collection, id: decoded, value };
}

function update(state, change) {
  if (change === undefined) return;
  const { collection, id, value } = change;
  if (collection === 'settings') {
    if (value === undefined) throw new Error('workspaces settings resnapshot required');
    state.settings = value;
  } else if (value === undefined) {
    state[collection].delete(id);
  } else {
    state[collection].set(id, value);
  }
}

function blank(boundary = 0, revision = 0) {
  return {
    boundary, revision, seq: boundary, projects: new Map(), leases: new Map(),
    ids: new Map(), sequences: new Set(), settings: null,
  };
}

function record(state, event, fingerprint) {
  state.ids.set(event.event_id, { seq: event.seq, fingerprint });
  state.sequences.add(event.seq);
  state.seq = event.seq;
}

function replay(state, event, fingerprint) {
  const previous = state.ids.get(event.event_id);
  if (previous) {
    if (previous.seq !== event.seq || previous.fingerprint !== fingerprint) throw new Error('conflicting workspaces replay');
    return true;
  }
  if (state.sequences.has(event.seq)) throw new Error('conflicting workspaces sequence');
  return false;
}

function ordered(map) {
  return [...map.keys()].sort().map((id) => map.get(id));
}

// Environment inventory, with settings for [environment_id, null]. The
// authenticated reader supplies the principal binding for leases and pages,
// whose R1 DTOs omit it. A project settings view needs its own projection.
export class WorkspacesProjection {
  #scope;
  #environment;
  #principal;
  #pageSize;
  #current = blank();
  #pending = null;

  constructor(scope, pageSize = 100) {
    if (!uuid(scope?.environment_id) || !uuid(scope?.principal_id) || Object.hasOwn(scope, 'project_id') ||
        !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error('invalid workspaces scope');
    this.#scope = scope;
    this.#environment = scope.environment_id;
    this.#principal = scope.principal_id;
    this.#pageSize = pageSize;
  }

  #check(scope) {
    if (scope !== this.#scope || scope.environment_id !== this.#environment || scope.principal_id !== this.#principal ||
        Object.hasOwn(scope, 'project_id')) throw new Error('workspaces scope changed');
  }

  read(scope) {
    this.#check(scope);
    const { boundary, revision, seq, projects, leases, settings } = this.#current;
    return structuredClone({ as_of_seq: boundary, revision, seq, settings, projects: ordered(projects), leases: ordered(leases) });
  }

  abort(scope) {
    this.#check(scope);
    this.#pending = null;
  }

  begin(page, scope) {
    this.#check(scope);
    this.#pending = null;
    if (!Number.isSafeInteger(page?.revision) || !Number.isSafeInteger(page.as_of_seq) ||
        page.revision < this.#current.revision || page.as_of_seq < this.#current.seq) {
      throw new Error('invalid workspaces snapshot');
    }
    this.#pending = {
      id: page.snapshot_id, cursor: undefined, cursors: new Set(), lastKey: '',
      state: blank(page.as_of_seq, page.revision), changes: [], bytes: 0,
    };
    this.append(page, undefined, scope);
  }

  append(page, cursor, scope) {
    this.#check(scope);
    try {
      const pending = this.#pending;
      if (!pending || cursor !== pending.cursor || !uuid(page?.snapshot_id) || page.snapshot_id !== pending.id ||
          page.revision !== pending.state.revision || page.as_of_seq !== pending.state.boundary ||
          !Array.isArray(page.projects) || !Array.isArray(page.leases) ||
          !validateAgainst('workspacesFeatureSnapshot', page).valid) throw new Error('invalid workspaces page');

      const count = page.leases.length + page.projects.length;
      if (count > this.#pageSize || bytes(JSON.stringify(page)) > MAX_BYTES ||
          (count === 0 && (cursor !== undefined || page.next_cursor !== undefined)) ||
          page.settings.origin === 'project') throw new Error('invalid workspaces page');
      const settingsKey = canonical(page.settings);
      if (pending.settingsKey !== undefined && settingsKey !== pending.settingsKey) {
        throw new Error('workspaces snapshot settings changed');
      }
      if (pending.settingsKey === undefined) {
        pending.settingsKey = settingsKey;
        pending.state.settings = structuredClone(page.settings);
      }

      for (const [collection, field] of [['leases', 'lease_id'], ['projects', 'project_id']]) {
        for (const entity of page[collection]) {
          const id = entity[field];
          const key = `${collection}:${id}`;
          if (!uuid(id) || key <= pending.lastKey || !inEnvironment(collection, entity, this.#environment)) {
            throw new Error('invalid workspaces snapshot entity');
          }
          canonical(entity);
          pending.lastKey = key;
          pending.state[collection].set(id, structuredClone(entity));
        }
      }

      const next = page.next_cursor;
      if (next !== undefined) {
        if (next === '' || !next.isWellFormed() || bytes(next) > 512 || pending.cursors.has(next)) {
          throw new Error('invalid workspaces cursor');
        }
        pending.cursors.add(next);
        pending.cursor = next;
        return;
      }

      for (const change of pending.changes) update(pending.state, change);
      for (const [id, mark] of pending.state.ids) this.#current.ids.set(id, mark);
      for (const seq of pending.state.sequences) this.#current.sequences.add(seq);
      pending.state.ids = this.#current.ids;
      pending.state.sequences = this.#current.sequences;
      this.#current = pending.state;
      this.#pending = null;
    } catch (error) {
      this.#pending = null;
      throw error;
    }
  }

  receive(event, scope) {
    this.#check(scope);
    try {
      if (event?.environment_id !== this.#environment || Object.hasOwn(event, 'thread_id') ||
          event.module !== 'workspaces' || event.delivery !== 'inline' || !uuid(event.event_id) || event.seq < 1 ||
          !validateAgainst('streamEnvelope', event).valid) throw new Error('invalid workspaces event');

      const content = canonical(event);
      const size = bytes(content);
      if (size + bytes(`id: ${event.seq}\ndata: \n\n`) > FRAME_BYTES) throw new Error('workspaces frame exceeds limit');
      const change = eventChange(event, this.#environment);
      const fingerprint = createHash('sha256').update(content).digest('hex');
      const current = this.#current;
      const pending = this.#pending;
      const state = pending?.state ?? current;
      if (replay(current, event, fingerprint) || (pending && replay(state, event, fingerprint))) return 'duplicate';
      if (event.seq <= state.boundary) return 'covered';
      if (event.seq <= state.seq) throw new Error('workspaces events out of order');
      if (pending) {
        if (pending.bytes + size > MAX_BYTES) throw new Error('workspaces snapshot buffer overflow');
        pending.bytes += size;
        if (change !== undefined) pending.changes.push(structuredClone(change));
      } else {
        if (current.settings === null) throw new Error('workspaces snapshot required');
        update(current, structuredClone(change));
      }
      record(state, event, fingerprint);
      return pending ? 'buffered' : 'applied';
    } catch (error) {
      this.#pending = null;
      throw error;
    }
  }
}
