import AppKit
import Foundation

/// This flow is inert until a trusted host constructs it with an authenticated port.
@MainActor
struct ComposerNativeSelection {
    let port: any ComposerUploadPort
    let scopeRevision: () -> UUID
    var select: () -> URL? = { ComposerNativeSelection.pickFile() }
    var accept: (ComposerUploadPreview) throws -> Bool = { try ComposerNativeSelection.showPreview($0) }

    func run() async throws -> Data? {
        let scope = scopeRevision()
        guard let url = select() else { return nil }
        guard scopeRevision() == scope else { throw ComposerNativeSelectionError.scopeChanged }
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        return try await ComposerSelectionFlow(port: port, accept: accept, scopeRevision: scopeRevision).run(url: url)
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
