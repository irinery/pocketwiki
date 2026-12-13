import Foundation

@main struct CaptureJournalWorkerTests {
    static func run(_ binary: String, _ data: Data) throws -> (Int32, Data, Data) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: binary)
        let input = Pipe()
        let output = Pipe()
        let error = Pipe()
        process.standardInput = input
        process.standardOutput = output
        process.standardError = error
        try process.run()
        input.fileHandleForWriting.write(data)
        try input.fileHandleForWriting.close()
        let result = output.fileHandleForReading.readDataToEndOfFile()
        let diagnostic = error.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, result, diagnostic)
    }
    static func main() throws {
        guard CommandLine.arguments.count == 2 else { fatalError("missing binary") }
        let id = "40000000-0000-4000-8000-000000000001"
        let timestamp = "2026-01-01T00:00:00.000Z"
        let event: [String: Any] = [
            "event": "user-prompt-submit", "session_id": id, "ingest_key": "a", "prompt": "olá",
            "provider_id": NSNull(), "model_id": NSNull(), "sequence": 1,
        ]
        let assistant: [String: Any] = [
            "event": "assistant-response", "session_id": id, "ingest_key": "b", "message": "resposta",
            "provider_id": "p", "model_id": "m", "sequence": 2,
        ]
        let input: [String: Any] = [
            "timestamp": timestamp,
            "journal": [
                "events": [event, event, assistant],
                "ledger": ["sequence": 2, "accepted_keys": ["\(id):a": 1, "\(id):b": 2]],
            ],
        ]
        let (status, data, error) = try run(CommandLine.arguments[1], JSONSerialization.data(withJSONObject: input))
        guard status == 0, error.isEmpty,
            let records = try JSONSerialization.jsonObject(with: data) as? [String: [String: Any]],
            let record = records[id],
            let events = record["events"] as? [[String: Any]], let messages = record["messages"] as? [[String: Any]],
            events.count == 2, messages.count == 2,
            record["created_at"] as? String == timestamp, events[0]["prompt"] as? String == "olá",
            messages[1]["content"] as? String == "resposta"
        else { fatalError("parity failed") }
        var changed = event
        changed["prompt"] = "different"
        let conflict: [String: Any] = [
            "timestamp": timestamp,
            "journal": ["events": [event, changed], "ledger": ["sequence": 1, "accepted_keys": ["\(id):a": 1]]],
        ]
        let (bad, bytes, diagnostic) = try run(
            CommandLine.arguments[1], JSONSerialization.data(withJSONObject: conflict))
        guard bad != 0, bytes.isEmpty, diagnostic.isEmpty else { fatalError("conflict accepted") }
        let malformed = Data("{\"journal\":{},\"journal\":{},\"timestamp\":\"x\"}".utf8)
        let (bad2, bytes2, diagnostic2) = try run(CommandLine.arguments[1], malformed)
        guard bad2 != 0, bytes2.isEmpty, diagnostic2.isEmpty else { fatalError("duplicate key accepted") }
        print("capture parity ok")
    }
}
