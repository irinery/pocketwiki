# Memory recall identity: checkpoint for #63 / #81

## E2 follow-up for #87

The native scanner uses a heap to select the 500 newest sessions. It compares the inventory entry, the opened object and the directory entry before and after reading at most 16 MiB per file. It walks the path again from FD 3. The JS grant consumer checks the root descriptor across helper calls, waits for the final scan status, checks the deadline during ranking and reauthorizes before releasing the result. One frame can reach the internal ranker before a later frame fails. A partial result cannot be returned by that path.

The v1 JS recall now reads each selected record sequentially. Session reads validate the final component on one descriptor and reject malformed UTF-8. The filename must match the session ID, ignoring case for legacy recall. New JS captures, imports and mappings use compact JSON and check the encoded size against the existing 16 MiB limit. Capture validates the batch before writing its intent. No migration rewrites prior sessions.

Run the retained-fixture checks with Node 26 and a C11 compiler:

```sh
node --test Tests/Harness/memory/recall-projects.test.mjs \
  Tests/Harness/memory/recall-grant.test.mjs Tests/Harness/memory/trusted-session-reader.test.mjs \
  Tests/Harness/memory/reader-identity.test.mjs Tests/Harness/memory/session-object-read.test.mjs \
  Tests/Harness/memory/ranking-bounds.test.mjs
```

The tests cover selection against a full sort of 1,200 synthetic candidates, changed metadata, links, incomplete consumption, v1 capture and reopen, refused scoped capture before journaling, oversized import, Unicode boundaries and deadline checks. No RSS or end-to-end latency benchmark was taken. The JS path-based checks leave ancestor resolution to the host. Metadata alone cannot exclude transient replacements, aliases or mounts. Production provisioning, Swift parity, successful scoped capture with restart and replay, recovery authority, and the cross-process SERVICE-0013 rig remain open. Keep the capability disabled.

## JavaScript recall with a host-owned descriptor

`a0f02074c70624ee247f8cf322f79adff9193769` integrated the helper into `MemoryHarnessService.recallScoped`. The service authorizes the principal, environment, project, thread, association and optional personal note before asking its private `withRecallGrant` port for a live descriptor. The helper scans the requested namespace, checks the three pending-intent markers and streams bounded session records. It reads notes under the same grant. The service rejects absent grants, applies the existing 500-session and 16 MiB per-record limits, and keeps the five-second deadline. The follow-up returns an opaque completion to the host and rechecks policy and association after the grant callback settles, before returning any recall data.

The host is responsible for the lifetime and identity of the root descriptor and helper binary. Its lease must exclude concurrent writes, including the service's writers, and control renames, aliases, mounts and links in the subtree. It also needs to observe cancellation. A verified production provisioner and independent platform review remain prerequisites for SERVICE-0013.

### Local evidence and remaining E2 checks

On Darwin arm64 with Node v26.13.1, the following command passed 11 tests with zero skips against `85b8948f73b6de7d0429b7844f881ed883baf148` plus the follow-up changes in the worktree. The parent provisions a synthetic root once and passes FD 3 to a separate Node process. That service receives the helper and a separate empty writer root. The test uses process-local credentials and explicit fixture policy and association, and keeps its temporary files.

```sh
node --test Tests/Harness/memory/recall-projects.test.mjs \
  Tests/Harness/memory/recall-grant.test.mjs \
  Tests/Harness/memory/trusted-session-reader.test.mjs
```

| Gate | Verified in this run | Pending evidence |
| --- | --- | --- |
| #63 | Descriptor-only recall in the child, legitimate history, invalid records, size limit, optional personal note and thread-only recall | Production host isolation and authority, supported platforms, and independent containment review. Swift, v1 recall, and other JS path-based reads remain outside this change. |
| #81 / SERVICE-0013 01-01, 01-02, 01-04 | Both authorized projects have overlapping search terms and the same session IDs, yet return only their own history. Repeat recall reproduces ranking, IDs and SHA-256. Different project, environment and invalid association are rejected. Returned text is tagged `history` / `historical`. Revocation during grant release suppresses publication. | Capture through the real service, retry after lost ack and restart with a single stored incidence, Kernel authorization, and the full SERVICE-0013 rig. |
| #82 | Recall refuses preexisting capture, note and import intents and preserves the synthetic marker bytes. | Approved recovery authority, receipt verification, fencing, revocation and interruption testing against the real store. |
| #83 / SERVICE-0013 01-03, 01-05 | An unassigned v1 record under the granted root stays outside project recall. | Authorized mapping and cross-scope refusal, concurrent note CAS, and pagination/replay with mutation and a cold client cache. |

The focused run used synthetic state and performed read-only service operations. Full E2 evidence requires the rig, the final tested commit SHA, and all pinned dependency identities. `Ready` and SERVICE-0013 remain open.

## Historical review of `1f8fa86`

`MemoryHarnessService` currently receives a pathname, not a trusted directory descriptor. `#storeFor` and `secureDirectory` perform pathname operations, and `scopedSessions` checks a pathname with `lstat` before reading that pathname again. The file may therefore differ from the checked object, and validating only the final component does not bind its ancestors. Similar pathname reads exist in capture, legacy mapping and metadata. This review does not establish containment, isolation or safety of those paths.

A candidate authority boundary is a runtime-owned memory-root grant, opened and authenticated before handing a live directory descriptor to `MemoryHarnessService`. The service would derive a namespace-relative path only after policy and association authorization, and pass the grant plus relative name to a platform reader that resolves beneath the grant without following links, checks regular-file type and size, and reads from the same descriptor with a bounded stream. Its contract must also define directory replacement, hardlinks, ownership, lifetime and errors. A pathname supplied by the request or freshly opened after validation is not such a grant. This is a proposed boundary, not an implemented or verified port.

The existing composer reader is not an available implementation: `readAuthorizedFile` returns `ERR_UNAVAILABLE` because containment and hardlink uniqueness have not been proved together. The C helper's post-open link-count check is not by itself that proof. Do not enable the SERVICE-0013 path on the strength of this checkpoint. The memory service's direct methods currently contain the vulnerable read and are not themselves made fail-closed by this document.

A read-only smoke check on the base confirmed deterministic event validation, rejection of an empty batch, and distinct derived pathnames for two project IDs. This is not evidence of authorization, persisted capture, recall provenance, ranking, restart recovery, or filesystem containment. No race, symlink, path-swap, or exploit scenario was run. The capture path removes its intent journal on commit, so it was not executed under the current no-deletion constraint.

Remaining work: establish and review the root-grant and platform threat model; implement and integrate the bounded descriptor-based reader and fail-closed capability gate; validate legitimate service behavior and the required adversarial cases under separately authorized conditions; then run #81's rig and record its exact tested revision. No production code was changed here.

## Historical host-side reader prototype

`trusted-session-reader.mjs` and `trusted-session-reader.c` provide an opt-in, host-side primitive for reading a v2 session using a directory descriptor inherited as FD 3. The helper walks components with `openat` and `O_NOFOLLOW`, checks owner and write permissions of the root and descendants, checks regular-file type, link count and the existing 16 MiB limit on the same opened descriptor, and bounds the stream. The JS wrapper derives the namespace and session path, imposes a 5 second timeout, and accepts only a matching session record with a messages array.

This primitive is **not connected to `MemoryHarnessService`** and does not make its pathname operations safe. Its host must supply a genuine root grant, a trusted helper executable, and exclusive protection against untrusted changes to the entire subtree during each call, including renames and hardlink creation. UID and permission checks cannot establish these assumptions or protect against same-user writers. The repository currently has no verified provisioner enforcing them. Do not expose this reader as an authorization or containment boundary, or enable service recall using it, without that provisioner and independent review. It does not resolve #63 or #81.

The 16 MiB bound matches `scopedSessions` in `src/memory/store.mjs`; the 5 second timeout matches the recall limit documented in RFC 0013. The focused test builds the helper and reads a legitimate v2 session, then checks separate malformed and oversized files created exclusively: `node --test Tests/Harness/memory/trusted-session-reader.test.mjs`. It leaves its temporary fixtures in place and exercises no path swapping, races or containment attacks. The positive result does not verify the host assumptions, production integration or other platforms.
