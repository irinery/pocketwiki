import Foundation
import CoreFoundation
import CryptoKit

enum MemoryProjectionError: Error { case invalid }

private let maxPrivate = 16 * 1024 * 1024
typealias MemoryProjectionObject = [String: Any]
private func exact(_ value: MemoryProjectionObject, _ required: Set<String>, _ optional: Set<String> = []) -> Bool {
    let keys = Set(value.keys)
    return required.isSubset(of: keys) && keys.isSubset(of: required.union(optional))
}
private func integer(_ value: Any?) -> Int? {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
          !["f", "d"].contains(String(cString: n.objCType)), n.int64Value >= 0,
          n.int64Value <= 9_007_199_254_740_991 else { return nil }
    return n.intValue
}
private func uuid(_ value: Any?) -> String? {
    guard let s = value as? String,
          s.utf8.count == 36, s.range(of: #"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"#, options: .regularExpression) != nil else { return nil }
    return s
}
func memoryProjectionEncode(_ value: Any) throws -> Data {
    guard JSONSerialization.isValidJSONObject(value) else { throw MemoryProjectionError.invalid }
    return try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])
}
private struct State {
    var revision = 0, seq = 0, bytes = 0
    var notes: [String: MemoryProjectionObject] = [:]
    var seen: [Int: Data] = [:]
    var ids = Set<String>()
}
private struct Pending {
    let id: String, revision: Int, boundary: Int
    var cursor: String?, cursors = Set<Data>(), notes: [String: MemoryProjectionObject] = [:], bytes = 0
    var stream: State
}
// One instance belongs to one authenticated session. The caller supplies
// private, decoded JSON frames and is responsible for discarding the
// projection on revocation. A different scope permanently closes it.
final class HarnessPrivateMemoryProjection {
    private let scopeBytes: Data, environment: String, project: String?, thread: String?
    private var state = State(), pending: Pending?
    private var discarded = false
    init(_ scope: MemoryProjectionObject) throws {
        guard exact(scope, ["principal_id", "environment_id"], ["project_id", "thread_id"]), uuid(scope["principal_id"]) != nil,
              let environment = uuid(scope["environment_id"]),
              scope["project_id"] == nil || uuid(scope["project_id"]) != nil,
              scope["thread_id"] == nil || uuid(scope["thread_id"]) != nil,
              scope["project_id"] != nil || scope["thread_id"] != nil else { throw MemoryProjectionError.invalid }
        scopeBytes = try memoryProjectionEncode(scope); self.environment = environment
        project = scope["project_id"] as? String; thread = scope["thread_id"] as? String
    }
    func discard() {
        discarded = true
        pending = nil
        state = State()
    }

    private func check(_ scope: Any?) throws {
        guard !discarded, let scope = scope as? MemoryProjectionObject,
              (try? memoryProjectionEncode(scope)) == scopeBytes else {
            discard()
            throw MemoryProjectionError.invalid
        }
    }
    private func note(_ obj: Any?) throws -> (String, MemoryProjectionObject) {
        guard let note = obj as? MemoryProjectionObject, exact(note, ["namespace", "content", "revision"]),
              let content = note["content"] as? String, content.utf8.count <= 16384,
              let revision = integer(note["revision"]), let ns = note["namespace"] as? MemoryProjectionObject,
              exact(ns, ["environment_id", "schema_version", "note_revision"], ["project_id", "thread_id"]),
              uuid(ns["environment_id"]) == environment, integer(ns["schema_version"]) == 2,
              integer(ns["note_revision"]) == revision else { throw MemoryProjectionError.invalid }
        func optionalID(_ value: Any?) throws -> String? {
            guard let value else { return nil }; if value is NSNull { return nil }
            guard let id = uuid(value) else { throw MemoryProjectionError.invalid }; return id
        }
        let p = try optionalID(ns["project_id"]), t = try optionalID(ns["thread_id"])
        guard p == project, thread == nil || t == thread else { throw MemoryProjectionError.invalid }
        let key = try memoryProjectionEncode([environment, p as Any? ?? NSNull(), t as Any? ?? NSNull()])
        guard let text = String(data: key, encoding: .utf8) else { throw MemoryProjectionError.invalid }
        return (text, note)
    }
    private func page(_ value: Any?) throws -> (MemoryProjectionObject, String, Int, Int, [Any], String?) {
        guard let page = value as? MemoryProjectionObject, exact(page, ["snapshot_id", "revision", "as_of_seq", "notes"], ["next_cursor"]),
              let id = uuid(page["snapshot_id"]), let rev = integer(page["revision"]), let seq = integer(page["as_of_seq"]), rev == seq,
              let notes = page["notes"] as? [Any], notes.count <= 100 else { throw MemoryProjectionError.invalid }
        var cursor: String?
        if let value = page["next_cursor"] { guard let s = value as? String, !s.isEmpty, s.utf8.count <= 512 else { throw MemoryProjectionError.invalid }; cursor = s }
        return (page, id, rev, seq, notes, cursor)
    }
    func begin(_ value: Any?, scope: Any?) throws {
        try check(scope)
        pending = nil
        let (_, id, rev, seq, _, _) = try page(value)
        guard rev >= state.revision, seq >= state.seq else { throw MemoryProjectionError.invalid }
        pending = Pending(id: id, revision: rev, boundary: seq, stream: State(revision: rev, seq: seq))
        try append(value, nil, scope: scope)
    }
    func append(_ value: Any?, _ cursor: String?, scope: Any?) throws {
        try check(scope)
        do {
            guard var p = pending else { throw MemoryProjectionError.invalid }
            let (page, id, rev, seq, notes, next) = try page(value)
            guard cursor.map({ Data($0.utf8) }) == p.cursor.map({ Data($0.utf8) }), id == p.id, rev == p.revision, seq == p.boundary else { throw MemoryProjectionError.invalid }
            let size = try memoryProjectionEncode(page).count
            guard size <= maxPrivate - p.bytes else { throw MemoryProjectionError.invalid }
            for n in notes { let (key, item) = try note(n); guard p.notes[key] == nil else { throw MemoryProjectionError.invalid }; p.notes[key] = item }
            if let next { guard !notes.isEmpty, p.cursors.insert(Data(next.utf8)).inserted else { throw MemoryProjectionError.invalid } }
            p.bytes += size; p.cursor = next
            if next == nil {
                for (key, value) in p.stream.notes {
                    if let previous = p.notes[key] {
                        guard let revision = integer(value["revision"]), let prior = integer(previous["revision"]), revision > prior else { throw MemoryProjectionError.invalid }
                    }
                    p.notes[key] = value
                }
                p.stream.notes = p.notes; state = p.stream; pending = nil
            } else { pending = p }
        } catch { pending = nil; throw error }
    }
    func batch(_ after: Int, _ events: [Any], scope: Any?) throws {
        try check(scope)
        do { try applyBatch(after, events) }
        catch { pending = nil; throw error }
    }
    private func applyBatch(_ after: Int, _ events: [Any]) throws {
        guard events.count <= 100 else { throw MemoryProjectionError.invalid }
        var next = pending?.stream ?? state, previous = after
        for value in events {
            guard let event = value as? MemoryProjectionObject, exact(event, ["event_id", "sequence", "entity_type", "entity_key", "change", "value"]),
                  let id = uuid(event["event_id"]), let sequence = integer(event["sequence"]), sequence > previous,
                  event["entity_type"] as? String == "MemoryNote", event["change"] as? String == "upsert",
                  thread != nil || sequence == previous + 1 else { throw MemoryProjectionError.invalid }
            let (key, item) = try note(event["value"])
            guard event["entity_key"] as? String == key else { throw MemoryProjectionError.invalid }
            let eventBytes = try memoryProjectionEncode(event)
            let digest = Data(SHA256.hash(data: eventBytes))
            if sequence <= next.seq { guard next.seen[sequence] == digest else { throw MemoryProjectionError.invalid }; previous = sequence; continue }
            guard previous == next.seq, next.ids.insert(id).inserted, eventBytes.count <= maxPrivate - next.bytes else { throw MemoryProjectionError.invalid }
            if let old = next.notes[key] {
                guard let revision = integer(item["revision"]), let prior = integer(old["revision"]), revision > prior else { throw MemoryProjectionError.invalid }
            }
            next.notes[key] = item; next.seq = sequence; next.revision = sequence
            next.seen[sequence] = digest; next.bytes += eventBytes.count; previous = sequence
        }
        guard after <= next.seq else { throw MemoryProjectionError.invalid }
        if var current = pending { current.stream = next; pending = current } else { state = next }
    }
    func read(scope: Any?) throws -> MemoryProjectionObject {
        try check(scope)
        return ["revision": state.revision, "seq": state.seq, "notes": state.notes.keys.sorted().compactMap { state.notes[$0] }]
    }
}
