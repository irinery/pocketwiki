import Darwin
import Foundation

// Private one-command client. The owner holds both live grants and the store.
private struct Bootstrap: Codable {
    let principal_id: String
    let command: Command
}
private struct Command: Codable, Sendable {
    let protocol_major: Int
    let command_id, environment_id, operation: String
    let expected_revision: Int
    var input: Input
}
private struct Input: Codable, Sendable {
    let namespace: PocketMemoryNamespace
    let events: [PocketMemoryIncomingEvent]
}

@main struct OwnerCaptureWorker {
    static func main() async {
        do { try await run() } catch { exit(1) }
    }

    // The host waits for the command before sending the acknowledgement.
    // Reject duplicate keys, unknown fields and any extra frame.
    private static func frame<T: Codable>(_ type: T.Type, limit: Int) throws -> T {
        var data = Data()
        while true {
            let chunk = FileHandle.standardInput.availableData
            guard !chunk.isEmpty, chunk.count <= limit + 1 - data.count else { throw Invalid.input }
            data.append(chunk)
            if chunk.contains(10) { break }
        }
        guard data.last == 10, !data.dropLast().contains(10) else { throw Invalid.input }
        data.removeLast()
        var scan = UniqueMemoryJSON(bytes: Array(data))
        try scan.value()
        guard scan.at == data.count else { throw Invalid.input }
        let parsed = try JSONDecoder().decode(type, from: data)
        func canonical(_ raw: Data) throws -> Data {
            try JSONSerialization.data(withJSONObject: JSONSerialization.jsonObject(with: raw), options: [.sortedKeys])
        }
        guard try canonical(data) == canonical(JSONEncoder().encode(parsed)) else { throw Invalid.input }
        return parsed
    }

    private static func run() async throws {
        let request = try frame(Bootstrap.self, limit: (1 << 20) + 66)
        let command = request.command
        let ns = command.input.namespace
        guard command.protocol_major == 1, command.operation == "memory.capture_scoped",
              UUID(uuidString: command.command_id)?.uuidString.lowercased() == command.command_id,
              (0...9_007_199_254_740_991).contains(command.expected_revision),
              ns.environmentID == command.environment_id, ns.projectID != nil, ns.threadID != nil else { throw Invalid.input }
        let actor = PocketMemoryAuthorization(principalID: request.principal_id, environmentID: ns.environmentID,
            aggregateID: ns.projectID, threadID: ns.threadID, scopes: ["memory.write"])
        let scope = try ns.validated()
        let client = PocketMemoryHarnessService(directory: URL(fileURLWithPath: "/dev/null"),
            policy: { id, target, permission, personal in
                id.principalID == actor.principalID && target == scope && permission == "memory.write" && !personal
            }, association: { id, target in id.principalID == actor.principalID && target == scope },
            submitCapture: { id, original, events in
                guard id.principalID == actor.principalID, original == ns else { throw Invalid.input }
                var envelope = command
                envelope.input = Input(namespace: original, events: events)
                var bytes = try JSONEncoder().encode(envelope)
                guard bytes.count <= 1 << 20 else { throw Invalid.input }
                bytes.append(10)
                try FileHandle.standardOutput.write(contentsOf: bytes)
                let ack = try frame(PocketMemoryCaptureResponse.self, limit: 4096)
                guard FileHandle.standardInput.availableData.isEmpty else { throw Invalid.input }
                return ack
            })
        let ack = try await client.captureScoped(actor, namespace: ns, events: command.input.events)
        guard ack.acceptedKeys == command.input.events.map(\.ingestKey) else { throw Invalid.input }
        try FileHandle.standardOutput.write(contentsOf: Data("PASS\n".utf8))
    }
}
