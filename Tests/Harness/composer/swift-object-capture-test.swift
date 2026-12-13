import CryptoKit
import Darwin
import Foundation

@main
struct ComposerObjectCaptureTest {
    static func main() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("composer-native-capture-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        let url = root.appendingPathComponent("anexo.txt")
        let original = Data("Anexo legítimo: café".utf8)
        try original.write(to: url)
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW)
        precondition(fd >= 0)
        defer { close(fd) }
        let capture = try ComposerObjectCapture.capture(descriptor: fd, filename: "anexo.txt", mime: "text/plain", maxBytes: original.count)
        precondition(capture.bytes == original)
        precondition(capture.sha256 == SHA256.hash(data: original).map { String(format: "%02x", $0) }.joined())
        try Data("conteúdo alterado".utf8).write(to: url)
        precondition(capture.bytes == original)
        do {
            _ = try ComposerObjectCapture.capture(descriptor: fd, filename: "anexo.txt", mime: "text/plain", maxBytes: 1)
            preconditionFailure("limite ignorado")
        } catch ComposerObjectCaptureError.unavailable {}
        do {
            _ = try ComposerObjectCapture.capture(descriptor: fd, filename: "../anexo.txt", mime: "text/plain", maxBytes: 1024)
            preconditionFailure("nome inválido aceito")
        } catch ComposerObjectCaptureError.invalidMetadata {}
        do {
            _ = try ComposerObjectCapture.capture(descriptor: fd, filename: "anexo.txt", mime: "image/png", maxBytes: 2_097_153)
            preconditionFailure("limite de MIME ignorado")
        } catch ComposerObjectCaptureError.invalidMetadata {}
        print("native object capture: ok; fixture: \(root.path)")
    }
}
