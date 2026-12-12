import Foundation

@main struct PrivateUploadAdversarial {
    @MainActor static func main() async throws {
        let port = try ComposerPrivateUploadPort(port: Int(CommandLine.arguments[1])!, thread: UUID(uuidString: "44444444-4444-4444-8444-444444444444")!, bearer: readLine()!)
        let object = ComposerCapturedObject(filename: "input.txt", mime: "text/plain", bytes: Data("hello".utf8), sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
        do {
            _ = try await port.preview(object)
            preconditionFailure("unexpected preview")
        } catch ComposerPrivateUploadError.httpStatus(302) {
            precondition(CommandLine.arguments[2] == "redirect")
        } catch ComposerPrivateUploadError.invalidResponse {
            precondition(CommandLine.arguments[2] == "divergent")
        }
    }
}
