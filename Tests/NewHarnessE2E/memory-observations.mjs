import { isDeepStrictEqual } from 'node:util';
import {
  recallCases, descriptorCases, captureCases, captureFileCases, captureReplayCases,
  capturePublicationDenials, resumeDenials, reconcileCases, writeCases
} from './kernel-recall-proof.mjs';

// These are observations of the private SERVICE-0013 probe, not a gate or
// an authorization decision. The caller supplies the expected execution mode.
export function validateMemoryObservations(observations, options) {
  try {
    if (!options || Object.getPrototypeOf(options) !== Object.prototype ||
        Object.keys(options).length !== 1 || !Object.hasOwn(options, 'crossUID')) throw new Error();
    const { crossUID } = options;
    if (typeof crossUID !== 'boolean') throw new Error();
    const projection = { pages:2, initial_notes:2, final_notes:3, applied:1,
      duplicates:2, scope_discarded:true, distinct_processes:true };
    const expected = {
      // 01-01: scoped history and verified hashes; 01-02: committed capture and replay.
      // 01-03: mapping and CAS; 01-04: path/authority boundaries.
      // 01-05: atomic projection, pagination, replay and scope isolation.
      checks: {
        '01-01': { hashes_verified:2, scopes:3 },
        '01-02': { ack_lost:true, separate_processes:true, persisted_messages:1, accepted_keys_stable:true },
        '01-03': { mapped:true, cas_conflicts:1 },
        '01-04': { traversal_denied:true, symlink_denied:true, historical_only:true },
        '01-05': { pages:3, as_of_seq:101, events_applied:1, final_notes:102 }
      },
      additional: { ingest_collision_rejected:true, interrupted_intent_preserved:true, portable_export_redacted:true },
      projection,
      swift_replay: projection,
      immutable_cross_uid: crossUID,
      committed_recall: {
        clients:['js', 'swift'], confirmed_after_restart:true, exact_sessions:true,
        publication_denials:capturePublicationDenials, cancellation_reserved:true,
        activation_checked:crossUID, cross_uid:crossUID
      },
      historical_delivery: { separate_user_data:true, question_bound:true, system_unchanged:true,
        redirects_denied:true, single_use:true, destination_bound:true, expires_after_handoff:true,
        middleware_requires_strict_output:true },
      guarded_snapshot: { clients:['js','swift'], boundary:101, pages:[50,50,1], replayed:3,
        applied:1, final_notes:102, fresh_pages:[50,50,2], exact_inventory:true },
      guarded_projection: { pages:2, boundary:2, applied:2, final_notes:3, revision:4,
        edited_note_revision:2, clients:['js', 'swift'], revoked_read_denied:true, separate_principals:true },
      authorized_writes:writeCases, kernel_project_read:recallCases, bound_descriptor:descriptorCases,
      journal_stage:captureCases, capture_files:captureFileCases, committed_replay:captureReplayCases,
      approved_export: { private_host:true, separate_approval:true, exact_bytes:true, personal_note:false,
        text_redacted:true, destination_bound:true, revoked_denied:true, files:1 },
      capture_resume:{owner_clients:['js','swift'], exclusive_writer:true, terminal_integrity:true,
        guarded_ack:true, owner_recall:true, denied:resumeDenials}, reconciliation_writer_reserved:true, reconciliation_denials:reconcileCases
    };
    if (!isDeepStrictEqual(observations, expected)) throw new Error();
  } catch {
    throw new Error('observações de memória inválidas');
  }
}
