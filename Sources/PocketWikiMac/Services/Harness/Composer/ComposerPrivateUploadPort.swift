import CoreFoundation
import CryptoKit
import Foundation

private final class ComposerNoRedirect: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum ComposerPrivateUploadError: Error {
    case invalidHostConfiguration, payloadLimit, invalidResponse, httpStatus(Int), stalePreview
}

/// Constructed by the trusted host with its own listener port and credentials, never UI input.
/// The bearer is bound server-side to principal, environment and thread.
@MainActor
final class ComposerPrivateUploadPort: ComposerUploadPort {
    private let thread: UUID
    private let bearer: String
    private let baseURL: URL
    private var pending: (id: UUID, hash: String, size: Int, kind: String)?
    private let limit = 1_048_576 // Existing HTTP request limit; also caps received bodies.

    init(port: Int, thread: UUID, bearer: String) throws {
        guard (1...65535).contains(port), !bearer.isEmpty,
              bearer.utf8.allSatisfy({ ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || ($0 >= 48 && $0 <= 57) || $0 == 45 || $0 == 95 }),
              let url = URL(string: "http://127.0.0.1:\(port)/v1/composer/upload/") else {
            throw ComposerPrivateUploadError.invalidHostConfiguration
        }
        self.thread = thread
        self.bearer = bearer
        self.baseURL = url

    }

    func preview(_ object: ComposerCapturedObject) async throws -> ComposerUploadPreview {
        pending = nil
        let json = try await post("preview", input: ["filename": object.filename, "mime": object.mime,
                                                      "content_base64": object.bytes.base64EncodedString()])
        guard keys(json, ["preview_id", "preview"]), let rawID = json["preview_id"] as? String,
              let id = UUID(uuidString: rawID), let preview = json["preview"] as? [String: Any],
              keys(preview, ["filename", "mime", "content_base64", "sha256", "trust"]),
              let filename = preview["filename"] as? String, filename == object.filename,
              let mime = preview["mime"] as? String, mime == object.mime,
              let encoded = preview["content_base64"] as? String, let bytes = Data(base64Encoded: encoded),
              bytes.base64EncodedString() == encoded, bytes == object.bytes,
              let hash = preview["sha256"] as? String, hash == object.sha256,
              hash == SHA256.hash(data: bytes).map({ String(format: "%02x", $0) }).joined(),
              preview["trust"] as? String == "untrusted_content" else { throw ComposerPrivateUploadError.invalidResponse }
        pending = (id, hash, bytes.count, mime.hasPrefix("image/") ? "image" : "file")
        return ComposerUploadPreview(id: id, filename: filename, mime: mime, bytes: bytes, sha256: hash)
    }

    func confirm(id: UUID, sha256: String) async throws -> Data {
        guard let expected = pending, expected.id == id, expected.hash == sha256 else { throw ComposerPrivateUploadError.stalePreview }
        pending = nil // Never retry an uncertain mutation.
        let result = try await post("confirm", input: ["preview_id": id.uuidString.lowercased(), "sha256": sha256])
        guard keys(result, ["reference"]), let ref = result["reference"] as? [String: Any],
              keys(ref, ["reference_id", "kind", "sha256", "size_bytes", "trust"]),
              let refID = ref["reference_id"] as? String, UUID(uuidString: refID) != nil,
              ref["kind"] as? String == expected.kind, ref["sha256"] as? String == expected.hash,
              let size = ref["size_bytes"] as? NSNumber, CFGetTypeID(size) != CFBooleanGetTypeID(),
              size.doubleValue == Double(expected.size), ref["trust"] as? String == "untrusted_content" else {
            throw ComposerPrivateUploadError.invalidResponse
        }
        return try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    }

    private func keys(_ value: [String: Any], _ expected: Set<String>) -> Bool { Set(value.keys) == expected }

    private func post(_ path: String, input: [String: Any]) async throws -> [String: Any] {
        let body = try JSONSerialization.data(withJSONObject: ["thread_id": thread.uuidString.lowercased(), "input": input], options: [.sortedKeys])
        guard body.count <= limit else { throw ComposerPrivateUploadError.payloadLimit }
        var request = URLRequest(url: baseURL.appendingPathComponent(path))
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let data = try await Task.detached { try await Self.receive(request) }.value
        try Task.checkCancellation()
        guard let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw ComposerPrivateUploadError.invalidResponse }
        return result
    }

    private nonisolated static func receive(_ request: URLRequest) async throws -> Data {
        let limit = 1_048_576
        let config = URLSessionConfiguration.ephemeral
        config.connectionProxyDictionary = ["HTTPEnable": 0, "HTTPSEnable": 0, "SOCKSEnable": 0]
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpShouldSetCookies = false
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 30
        let session = URLSession(configuration: config, delegate: ComposerNoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (stream, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse else { throw ComposerPrivateUploadError.invalidResponse }
        guard http.statusCode == 200 else { throw ComposerPrivateUploadError.httpStatus(http.statusCode) }
        guard http.mimeType?.lowercased() == "application/json", http.expectedContentLength <= Int64(limit) else { throw ComposerPrivateUploadError.invalidResponse }
        var data = Data()
        for try await byte in stream {
            guard data.count < limit else { throw ComposerPrivateUploadError.payloadLimit }
            data.append(byte)
        }
        return data
    }
}
