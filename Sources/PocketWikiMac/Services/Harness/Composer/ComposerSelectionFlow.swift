import Darwin
import Foundation

struct ComposerUploadPreview {
    let id: UUID
    let filename: String
    let mime: String
    let bytes: Data
    let sha256: String
}

/// The host supplies authenticated, thread-bound calls to its private preview API.
@MainActor
protocol ComposerUploadPort {
    func preview(_ object: ComposerCapturedObject) async throws -> ComposerUploadPreview
    func confirm(id: UUID, sha256: String) async throws -> Data
}

enum ComposerNativeSelectionError: Error {
    case unsupportedFile
    case unavailable
    case previewMismatch
    case unrenderablePreview
}

/// The user accepts the exact bytes returned by the authenticated preview port.
@MainActor
struct ComposerSelectionFlow {
    let port: any ComposerUploadPort
    let accept: (ComposerUploadPreview) throws -> Bool

    func run(url: URL?) async throws -> Data? {
        guard let url else { return nil }
        let (mime, limit): (String, Int)
        switch url.pathExtension.lowercased() {
        case "txt": (mime, limit) = ("text/plain", 1_048_576)
        case "md", "markdown": (mime, limit) = ("text/markdown", 1_048_576)
        case "png": (mime, limit) = ("image/png", 2_097_152)
        case "jpg", "jpeg": (mime, limit) = ("image/jpeg", 2_097_152)
        default: throw ComposerNativeSelectionError.unsupportedFile
        }
        let fd = open(url.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        guard fd >= 0 else { throw ComposerNativeSelectionError.unavailable }
        defer { close(fd) }
        let captured = try ComposerObjectCapture.capture(descriptor: fd, filename: url.lastPathComponent, mime: mime, maxBytes: limit)
        let preview = try await port.preview(captured)
        guard preview.filename == captured.filename, preview.mime == captured.mime,
              preview.bytes == captured.bytes, preview.sha256 == captured.sha256 else {
            throw ComposerNativeSelectionError.previewMismatch
        }
        guard try accept(preview) else { return nil }
        return try await port.confirm(id: preview.id, sha256: preview.sha256)
    }
}
