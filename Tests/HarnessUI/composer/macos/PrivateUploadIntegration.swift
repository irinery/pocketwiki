import Foundation

@main
struct PrivateUploadIntegration {
    @MainActor static func main() async throws {
        let args = CommandLine.arguments
        let port = try ComposerPrivateUploadPort(port: Int(args[1])!, thread: UUID(uuidString: args[2])!, bearer: readLine()!)
        let fd = open(args[3], O_RDONLY | O_NONBLOCK)
        precondition(fd >= 0)
        defer { close(fd) }
        let capture = try ComposerObjectCapture.capture(descriptor: fd, filename: "input.txt", mime: "text/plain", maxBytes: 1_048_576)
        let preview = try await port.preview(capture)
        precondition(preview.bytes == capture.bytes)
        let result = try await port.confirm(id: preview.id, sha256: preview.sha256)
        let json = try JSONSerialization.jsonObject(with: result) as! [String: Any]
        let reference = json["reference"] as! [String: Any]
        precondition(reference["sha256"] as? String == capture.sha256)
        do { _ = try await port.confirm(id: preview.id, sha256: preview.sha256); preconditionFailure("replay") }
        catch ComposerPrivateUploadError.stalePreview { }
        let large = ComposerCapturedObject(filename: "large.txt", mime: "text/plain", bytes: Data(count: 800_000), sha256: String(repeating: "0", count: 64))
        do { _ = try await port.preview(large); preconditionFailure("request limit") }
        catch ComposerPrivateUploadError.payloadLimit { }
        print("private upload integration passed")
    }
}
