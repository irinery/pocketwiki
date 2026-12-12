import Foundation

@MainActor
final class PreviewPort: ComposerUploadPort {
    var alter = false
    var onPreview: (() -> Void)?
    var previews = 0
    var confirmations: [(UUID, String)] = []
    let id = UUID()
    var last: ComposerCapturedObject?

    func preview(_ object: ComposerCapturedObject) async throws -> ComposerUploadPreview {
        previews += 1
        onPreview?()
        last = object
        return ComposerUploadPreview(id: id, filename: object.filename, mime: object.mime,
            bytes: alter ? Data("different".utf8) : object.bytes, sha256: object.sha256)
    }
    func confirm(id: UUID, sha256: String) async throws -> Data {
        confirmations.append((id, sha256))
        return Data("staged".utf8)
    }
}

@main
struct SelectionFlowCheck {
    @MainActor
    static func main() async throws {
        let url = URL(fileURLWithPath: CommandLine.arguments[1])
        let port = PreviewPort()
        var scope = UUID()
        var shown = 0
        let accepting = ComposerSelectionFlow(port: port, accept: { preview in
            shown += 1
            precondition(preview.bytes == port.last?.bytes)
            return true
        }, scopeRevision: { scope })
        let noSelection = try await accepting.run(url: nil)
        precondition(noSelection == nil && port.previews == 0 && shown == 0)
        let result = try await accepting.run(url: url)
        precondition(result == Data("staged".utf8) && port.previews == 1 && shown == 1)
        precondition(port.confirmations.count == 1 && port.confirmations[0].0 == port.id)
        precondition(port.confirmations[0].1 == port.last?.sha256)
        let rejecting = ComposerSelectionFlow(port: port, accept: { _ in false }, scopeRevision: { scope })
        let rejected = try await rejecting.run(url: url)
        precondition(rejected == nil && port.confirmations.count == 1)
        port.alter = true
        do {
            _ = try await accepting.run(url: url)
            preconditionFailure("a divergent preview must fail")
        } catch ComposerNativeSelectionError.previewMismatch { }
        precondition(shown == 1 && port.confirmations.count == 1)
        port.alter = false
        let switched = ComposerSelectionFlow(port: port, accept: { _ in
            scope = UUID()
            return true
        }, scopeRevision: { scope })
        do {
            _ = try await switched.run(url: url)
            preconditionFailure("scope transition must fail")
        } catch ComposerNativeSelectionError.scopeChanged { }
        precondition(port.confirmations.count == 1)
        port.onPreview = { scope = UUID() }
        do {
            _ = try await accepting.run(url: url)
            preconditionFailure("scope transition during preview must fail")
        } catch ComposerNativeSelectionError.scopeChanged { }
        precondition(port.confirmations.count == 1)
        print("selection flow passed")
    }
}
