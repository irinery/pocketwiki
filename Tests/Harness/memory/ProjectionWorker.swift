import Foundation
import CoreFoundation
import Darwin

private let maxFrame = 4 * 1024 * 1024
private func exact(_ value: MemoryProjectionObject, _ required: Set<String>) -> Bool { Set(value.keys) == required }
private func integer(_ value: Any?) -> Int? {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
          !["f", "d"].contains(String(cString: n.objCType)), n.int64Value >= 0,
          n.int64Value <= 9_007_199_254_740_991 else { return nil }
    return n.intValue
}
@main struct ProjectionWorker {
    static func main() {
        do { try run() } catch { try? reply(["ok": false]); exit(1) }
    }
    private static func reply(_ obj: MemoryProjectionObject) throws {
        var data = try memoryProjectionEncode(obj); guard data.count < maxFrame else { throw Invalid.input }; data.append(10)
        try FileHandle.standardOutput.write(contentsOf: data)
    }
    static func run() throws {
        var projection: HarnessPrivateMemoryProjection?, buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 65536)
        while true {
            let count = Darwin.read(STDIN_FILENO, &chunk, chunk.count)
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else { throw Invalid.input }
            var start = 0
            for end in 0..<count where chunk[end] == 10 {
                guard end - start <= maxFrame - buffer.count else { throw Invalid.input }
                buffer.append(contentsOf: chunk[start..<end])
                start = end + 1
                var scan = UniqueMemoryJSON(bytes: Array(buffer)); try scan.value(); scan.whitespace()
                guard scan.at == buffer.count, let obj = try JSONSerialization.jsonObject(with: buffer) as? MemoryProjectionObject,
                      let type = obj["type"] as? String else { throw Invalid.input }
                buffer.removeAll(keepingCapacity: true)
                if type == "init" {
                    guard projection == nil, exact(obj, ["type", "scope"]), let scope = obj["scope"] as? MemoryProjectionObject else { throw Invalid.input }
                    projection = try HarnessPrivateMemoryProjection(scope); try reply(["ok": true]); continue
                }
                if type == "close" { guard exact(obj, ["type"]) else { throw Invalid.input }; try reply(["ok": true]); return }
                guard let p = projection else { throw Invalid.input }
                switch type {
                case "begin": guard exact(obj, ["type", "scope", "page"]) else { throw Invalid.input }; try p.begin(obj["page"], scope: obj["scope"])
                case "append": guard exact(obj, ["type", "scope", "cursor", "page"]), let cursor = obj["cursor"] as? String else { throw Invalid.input }; try p.append(obj["page"], cursor, scope: obj["scope"])
                case "batch": guard exact(obj, ["type", "scope", "after_seq", "events"]), let after = integer(obj["after_seq"]), let events = obj["events"] as? [Any] else { throw Invalid.input }; try p.batch(after, events, scope: obj["scope"])
                case "read": guard exact(obj, ["type", "scope"]) else { throw Invalid.input }; try reply(["ok": true, "state": p.read(scope: obj["scope"])]); continue
                default: throw Invalid.input
                }
                try reply(["ok": true])
            }
            guard count - start <= maxFrame - buffer.count else { throw Invalid.input }
            buffer.append(contentsOf: chunk[start..<count])
        }
        throw Invalid.input
    }
}
