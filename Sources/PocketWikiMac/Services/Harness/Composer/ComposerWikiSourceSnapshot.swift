import CryptoKit
import Foundation

struct ComposerWikiSnapshotFile: Codable, Equatable, Sendable {
    let path: String
    let content: String
}

struct ComposerWikiSourcePayload: Codable, Equatable, Sendable {
    let loadedInMemory: Bool
    let available: Bool
    let files: [ComposerWikiSnapshotFile]

    enum CodingKeys: String, CodingKey {
        case available, files
        case loadedInMemory = "loaded_in_memory"
    }
}

enum ComposerWikiSourceError: Error, Equatable {
    case unauthorized
    case unavailable
    case invalidPath
    case unsupported
    case stale
    case invalidRange
}

/// An identity-bound view of content already held by the Wiki host.
/// It intentionally has no filesystem URL or path-reading fallback.
struct ComposerWikiSourceSnapshot: Sendable {
    private let identity: ComposerIdentity
    private let payload: ComposerWikiSourcePayload

    init(identity: ComposerIdentity, authorize: (ComposerIdentity) -> Bool, loadedFiles: [(path: String, content: String)]) throws {
        try identity.validate()
        guard authorize(identity) else { throw ComposerWikiSourceError.unauthorized }
        guard !loadedFiles.isEmpty else { throw ComposerWikiSourceError.unavailable }

        var seen = Set<String>()
        var files: [ComposerWikiSnapshotFile] = []
        for item in loadedFiles {
            let path = try Self.validatePath(item.path)
            guard seen.insert(path).inserted else { throw ComposerWikiSourceError.unavailable }
            guard Self.mime(for: path) != nil else { continue }
            let size = Data(item.content.utf8).count
            guard size <= Self.maxTextBytes else { continue }
            files.append(ComposerWikiSnapshotFile(path: path, content: item.content))
        }
        guard !files.isEmpty else { throw ComposerWikiSourceError.unavailable }

        self.identity = identity
        self.payload = ComposerWikiSourcePayload(loadedInMemory: true, available: true, files: files)
    }

    func serializedPayload(for identity: ComposerIdentity) throws -> ComposerWikiSourcePayload {
        try check(identity)
        return payload
    }

    func readFile(for identity: ComposerIdentity, relativePath: String) throws -> (bytes: Data, mime: String) {
        try check(identity)
        let path = try Self.validatePath(relativePath)
        guard let file = payload.files.first(where: { $0.path == path }) else { throw ComposerWikiSourceError.stale }
        guard let mime = Self.mime(for: path) else { throw ComposerWikiSourceError.unsupported }
        return (Data(file.content.utf8), mime)
    }

    func pageReference(for identity: ComposerIdentity, relativePath: String, referenceID: String = UUID().uuidString.lowercased()) throws -> ComposerContextReference {
        let source = try readFile(for: identity, relativePath: relativePath)
        let reference = ComposerContextReference(
            referenceID: referenceID,
            kind: .wiki,
            relativePath: relativePath,
            messageID: nil,
            sha256: Self.sha256(source.bytes),
            sizeBytes: source.bytes.count,
            trust: .untrustedContent
        )
        try reference.validate()
        return reference
    }

    func quoteReference(for identity: ComposerIdentity, relativePath: String, startByte: Int, endByte: Int, referenceID: String = UUID().uuidString.lowercased()) throws -> ComposerContextReference {
        let source = try readFile(for: identity, relativePath: relativePath).bytes
        guard startByte >= 0, endByte > startByte, endByte <= source.count else { throw ComposerWikiSourceError.invalidRange }
        let quote = source.subdata(in: startByte..<endByte)
        guard String(data: quote, encoding: .utf8) != nil, quote.count <= Self.maxTextBytes else { throw ComposerWikiSourceError.invalidRange }
        let reference = ComposerContextReference(
            referenceID: referenceID,
            kind: .quote,
            relativePath: relativePath,
            messageID: nil,
            sha256: Self.sha256(quote),
            sizeBytes: quote.count,
            trust: .untrustedContent
        )
        try reference.validate()
        return reference
    }

    private func check(_ candidate: ComposerIdentity) throws {
        try candidate.validate()
        guard candidate == identity else { throw ComposerWikiSourceError.unauthorized }
    }

    private static let maxTextBytes = 1_048_576

    private static func validatePath(_ value: String) throws -> String {
        let parts = value.split(separator: "/", omittingEmptySubsequences: false)
        guard !value.isEmpty,
              value.utf8.count <= 4096,
              !value.hasPrefix("/"),
              !value.contains("\\"),
              !value.contains("\0"),
              !parts.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." || $0.hasPrefix(".") }) else {
            throw ComposerWikiSourceError.invalidPath
        }
        return value
    }

    private static func mime(for path: String) -> String? {
        switch URL(fileURLWithPath: path).pathExtension.lowercased() {
        case "md": "text/markdown"
        case "txt": "text/plain"
        default: nil
        }
    }

    private static func sha256(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
