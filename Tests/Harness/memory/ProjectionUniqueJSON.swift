import Foundation

enum Invalid: Error { case input }

struct UniqueMemoryJSON {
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
            var keys = Set<Data>()
            if at < bytes.count && bytes[at] == 125 {
                at += 1
                return
            }
            while true {
                whitespace()
                let key = try string()
                guard keys.insert(Data(key.utf8)).inserted else { throw Invalid.input }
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
