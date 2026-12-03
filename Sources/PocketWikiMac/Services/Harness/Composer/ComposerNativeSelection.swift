import AppKit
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

/// This flow is inert until a trusted host constructs it with an authenticated port.
@MainActor
struct ComposerNativeSelection {
    let port: any ComposerUploadPort
    var select: () -> URL? = { ComposerNativeSelection.pickFile() }
    var accept: (ComposerUploadPreview) throws -> Bool = { try ComposerNativeSelection.showPreview($0) }

    func run() async throws -> Data? {
        guard let url = select() else { return nil }
        let (mime, limit): (String, Int)
        switch url.pathExtension.lowercased() {
        case "txt": (mime, limit) = ("text/plain", 1_048_576)
        case "md", "markdown": (mime, limit) = ("text/markdown", 1_048_576)
        case "png": (mime, limit) = ("image/png", 2_097_152)
        case "jpg", "jpeg": (mime, limit) = ("image/jpeg", 2_097_152)
        default: throw ComposerNativeSelectionError.unsupportedFile
        }
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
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

    private static func pickFile() -> URL? {
        let panel = NSOpenPanel()
        panel.title = "Selecionar anexo"
        panel.prompt = "Visualizar"
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.resolvesAliases = false
        return panel.runModal() == .OK ? panel.url : nil
    }

    private static func showPreview(_ preview: ComposerUploadPreview) throws -> Bool {
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 560, height: 360))
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        if preview.mime.hasPrefix("text/") {
            guard let text = String(data: preview.bytes, encoding: .utf8), Data(text.utf8) == preview.bytes else {
                throw ComposerNativeSelectionError.unrenderablePreview
            }
            let view = NSTextView(frame: scroll.bounds)
            view.isEditable = false
            view.isSelectable = true
            view.isVerticallyResizable = true
            view.textContainer?.widthTracksTextView = true
            view.string = text
            scroll.documentView = view
        } else {
            guard let image = NSImage(data: preview.bytes) else { throw ComposerNativeSelectionError.unrenderablePreview }
            let view = NSImageView(frame: scroll.bounds)
            view.imageScaling = .scaleProportionallyUpOrDown
            view.image = image
            scroll.documentView = view
        }
        let alert = NSAlert()
        alert.messageText = "Aceitar anexo?"
        alert.informativeText = "\(preview.filename) · \(preview.mime) · SHA-256 \(preview.sha256)"
        alert.accessoryView = scroll
        alert.addButton(withTitle: "Aceitar")
        alert.addButton(withTitle: "Cancelar")
        return alert.runModal() == .alertFirstButtonReturn
    }
}
