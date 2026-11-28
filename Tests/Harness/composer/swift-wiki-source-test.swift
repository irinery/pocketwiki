import Foundation
import CryptoKit

@main
struct ComposerWikiSourceSnapshotTest {
    static func main() throws {
        let identity = ComposerIdentity(
            principalID: "11111111-1111-4111-8111-111111111111",
            environmentID: "33333333-3333-4333-8333-333333333333",
            threadID: "44444444-4444-4444-8444-444444444444"
        )
        let content = "Cabeçalho — citação exata — fim"
        let bytes = Data(content.utf8)
        let snapshot = try ComposerWikiSourceSnapshot(
            identity: identity,
            authorize: { $0 == identity },
            loadedFiles: [(path: "docs/pagina.md", content: content)]
        )
        let payload = try snapshot.serializedPayload(for: identity)
        precondition(payload.loadedInMemory && payload.available)
        precondition(payload.files.map(\.path) == ["docs/pagina.md"])
        let loadedBytes = try snapshot.readFile(for: identity, relativePath: "docs/pagina.md").bytes
        precondition(loadedBytes == bytes)

        let quoteText = "citação exata"
        let quoteBytes = Data(quoteText.utf8)
        let offset = bytes.range(of: quoteBytes)!.lowerBound
        let quote = try snapshot.quoteReference(
            for: identity,
            relativePath: "docs/pagina.md",
            startByte: offset,
            endByte: offset + quoteBytes.count,
            referenceID: "55555555-5555-4555-8555-555555555555"
        )
        precondition(quote.kind == .quote && quote.sizeBytes == quoteBytes.count)
        precondition(quote.sha256 == digest(quoteBytes))

        do {
            _ = try snapshot.quoteReference(
                for: identity,
                relativePath: "docs/pagina.md",
                startByte: offset + 5,
                endByte: offset + 6
            )
            preconditionFailure("split UTF-8 scalar was accepted")
        } catch ComposerWikiSourceError.invalidRange {}

        do {
            _ = try snapshot.readFile(
                for: ComposerIdentity(
                    principalID: "22222222-2222-4222-8222-222222222222",
                    environmentID: identity.environmentID,
                    threadID: identity.threadID
                ),
                relativePath: "docs/pagina.md"
            )
            preconditionFailure("out-of-scope identity was accepted")
        } catch ComposerWikiSourceError.unauthorized {}

        do {
            _ = try snapshot.readFile(for: identity, relativePath: "../outside.md")
            preconditionFailure("path traversal was accepted")
        } catch ComposerWikiSourceError.invalidPath {}

        do {
            _ = try snapshot.readFile(for: identity, relativePath: "docs//pagina.md")
            preconditionFailure("non-canonical path was accepted")
        } catch ComposerWikiSourceError.invalidPath {}

        let encoded = try JSONEncoder().encode(payload)
        print(String(decoding: encoded, as: UTF8.self))
    }

    private static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
