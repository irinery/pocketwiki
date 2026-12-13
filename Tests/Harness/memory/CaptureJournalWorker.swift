import CoreFoundation
import Darwin
import Foundation

private enum Invalid: Error { case input }
private let limit = 2 * 1024 * 1024

// JSONSerialization accepts repeated keys, so inspect every object before
// decoding. The Foundation decoder subsequently validates the full grammar.
private struct UniqueJSON {
    let bytes: [UInt8]
    var at = 0
    mutating func whitespace() { while at < bytes.count && [9, 10, 13, 32].contains(bytes[at]) { at += 1 } }
    mutating func string() throws -> String {
        guard at < bytes.count && bytes[at] == 34 else { throw Invalid.input }
        let start = at
        at += 1
        while at < bytes.count {
            let c = bytes[at]
            at += 1
            if c == 92 {
                guard at < bytes.count else { throw Invalid.input }
                at += 1
                continue
            }
            if c == 34 {
                var wrapped = Data([91])
                wrapped.append(contentsOf: bytes[start..<at])
                wrapped.append(93)
                guard let a = try JSONSerialization.jsonObject(with: wrapped) as? [String], a.count == 1 else {
                    throw Invalid.input
                }
                return a[0]
            }
        }
        throw Invalid.input
    }
    mutating func value(_ depth: Int = 0) throws {
        guard depth < 64 else { throw Invalid.input }
        whitespace()
        guard at < bytes.count else { throw Invalid.input }
        switch bytes[at] {
        case 123:
            at += 1
            whitespace()
            var keys = Set<String>()
            if at < bytes.count && bytes[at] == 125 {
                at += 1
                return
            }
            while true {
                whitespace()
                let key = try string()
                guard keys.insert(key).inserted else { throw Invalid.input }
                whitespace()
                guard at < bytes.count && bytes[at] == 58 else { throw Invalid.input }
                at += 1
                try value(depth + 1)
                whitespace()
                guard at < bytes.count else { throw Invalid.input }
                if bytes[at] == 125 {
                    at += 1
                    return
                }
                guard bytes[at] == 44 else { throw Invalid.input }
                at += 1
            }
        case 91:
            at += 1
            whitespace()
            if at < bytes.count && bytes[at] == 93 {
                at += 1
                return
            }
            while true {
                try value(depth + 1)
                whitespace()
                guard at < bytes.count else { throw Invalid.input }
                if bytes[at] == 93 {
                    at += 1
                    return
                }
                guard bytes[at] == 44 else { throw Invalid.input }
                at += 1
            }
        case 34: _ = try string()
        default:
            let start = at
            while at < bytes.count && ![9, 10, 13, 32, 44, 93, 125].contains(bytes[at]) { at += 1 }
            guard at > start else { throw Invalid.input }
        }
    }
}
private func keys(_ obj: [String: Any], _ required: Set<String>, _ optional: Set<String> = []) -> Bool {
    let found = Set(obj.keys)
    return required.isSubset(of: found) && found.isSubset(of: required.union(optional))
}
private func integer(_ value: Any?) -> Int? {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
        !["f", "d"].contains(String(cString: n.objCType)), n.doubleValue == Double(n.intValue), n.intValue >= 0
    else { return nil }
    return n.intValue
}
private func nullable(_ value: Any?) throws -> String? {
    guard let value else { throw Invalid.input }
    if value is NSNull { return nil }
    guard let s = value as? String, s.unicodeScalars.count <= 120 else { throw Invalid.input }
    return s
}
private func same(_ a: String?, _ b: String?) -> Bool {
    switch (a, b) {
    case (nil, nil): return true
    case (let x?, let y?): return x.utf8.elementsEqual(y.utf8)
    default: return false
    }
}
private struct Payload {
    let event: String
    let prompt: String?
    let message: String?
    let provider: String?
    let model: String?
    let sequence: Int
}

@main struct CaptureJournalWorker {
    static func main() {
        do { try run() } catch { exit(1) }
    }
    static func run() throws {
        var input = Data()
        while true {
            let part = try FileHandle.standardInput.read(upToCount: min(65_536, limit + 1 - input.count)) ?? Data()
            if part.isEmpty { break }
            input.append(part)
            if input.count > limit { throw Invalid.input }
        }
        var scanner = UniqueJSON(bytes: Array(input))
        try scanner.value()
        scanner.whitespace()
        guard scanner.at == input.count else { throw Invalid.input }
        guard let root = try JSONSerialization.jsonObject(with: input) as? [String: Any],
            keys(root, ["journal", "timestamp"]),
            let timestamp = root["timestamp"] as? String,
            timestamp.range(of: #"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$"#, options: .regularExpression) != nil,
            let journal = root["journal"] as? [String: Any], keys(journal, ["events", "ledger"]),
            let events = journal["events"] as? [[String: Any]], (1...32).contains(events.count),
            let ledger = journal["ledger"] as? [String: Any], keys(ledger, ["sequence", "accepted_keys"]),
            let total = integer(ledger["sequence"]), let accepted = ledger["accepted_keys"] as? [String: Any]
        else { throw Invalid.input }
        let dateFormatter = ISO8601DateFormatter()
        dateFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = dateFormatter.date(from: timestamp), dateFormatter.string(from: date) == timestamp else {
            throw Invalid.input
        }
        let uuidPattern = #"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z"#
        let keyPattern = #"^[A-Za-z0-9_-]{1,64}\z"#
        let whitespace = CharacterSet(
            charactersIn:
                "\u{feff}\t\n\u{000b}\u{000c}\r \u{00a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}"
        )
        var records: [String: [String: Any]] = [:]
        var seen: [String: Payload] = [:]
        var seq = 0
        for item in events {
            guard
                keys(
                    item, ["event", "session_id", "ingest_key", "provider_id", "model_id", "sequence"],
                    ["prompt", "message"]),
                let event = item["event"] as? String, let id = item["session_id"] as? String,
                id.range(of: uuidPattern, options: .regularExpression) != nil,
                let key = item["ingest_key"] as? String, key.range(of: keyPattern, options: .regularExpression) != nil,
                let assigned = integer(item["sequence"]), assigned > 0
            else { throw Invalid.input }
            let provider = try nullable(item["provider_id"])
            let model = try nullable(item["model_id"])
            let prompt = item["prompt"] as? String
            let message = item["message"] as? String
            if item["prompt"] != nil && prompt == nil || item["message"] != nil && message == nil {
                throw Invalid.input
            }
            switch event {
            case "user-prompt-submit", "assistant-response":
                let text = event == "user-prompt-submit" ? prompt : message
                guard let text, text.unicodeScalars.count <= 8000, !text.trimmingCharacters(in: whitespace).isEmpty,
                    event == "user-prompt-submit" ? message == nil : prompt == nil
                else { throw Invalid.input }
            case "session-start", "stop", "session-end":
                guard prompt == nil && message == nil else { throw Invalid.input }
            default: throw Invalid.input
            }
            let fullKey = "\(id):\(key)"
            let payload = Payload(
                event: event, prompt: prompt, message: message, provider: provider, model: model, sequence: assigned)
            if let prior = seen[fullKey] {
                guard prior.event == event, prior.sequence == assigned, same(prior.prompt, prompt),
                    same(prior.message, message), same(prior.provider, provider), same(prior.model, model)
                else { throw Invalid.input }
            } else {
                seq += 1
                guard assigned == seq else { throw Invalid.input }
                seen[fullKey] = payload
            }
            guard integer(accepted[fullKey]) == assigned else { throw Invalid.input }
            var record =
                records[id] ?? [
                    "schema_version": 1, "id": id, "created_at": timestamp, "updated_at": timestamp, "messages": [],
                    "events": [],
                ]
            _ = try PocketMemoryStore.reduceCaptureRecord(&record, stored: item, now: timestamp, scoped: true)
            records[id] = record
        }
        guard seq == total, accepted.count == seen.count else { throw Invalid.input }
        let data = try JSONSerialization.data(withJSONObject: records, options: [.sortedKeys])
        guard data.count < limit else { throw Invalid.input }
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([10]))
    }
}
