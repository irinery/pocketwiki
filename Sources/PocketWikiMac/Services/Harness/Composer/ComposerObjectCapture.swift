import CryptoKit
import Darwin
import Foundation

/// Captures the bytes of an already-open object supplied by a trusted native host.
/// The caller owns the descriptor and must keep it open until this method returns.
/// An integer received over a client-controlled channel is not a grant.
struct ComposerCapturedObject: Equatable {
    let filename: String
    let mime: String
    let bytes: Data
    let sha256: String
}

enum ComposerObjectCaptureError: Error, Equatable {
    case invalidMetadata
    case unavailable
    case changed
}

enum ComposerObjectCapture {
    static func capture(descriptor: Int32, filename: String, mime: String, maxBytes: Int) throws -> ComposerCapturedObject {
        let mimeLimits = ["text/plain": 1_048_576, "text/markdown": 1_048_576, "image/png": 2_097_152, "image/jpeg": 2_097_152]
        guard let limit = mimeLimits[mime], maxBytes >= 0, maxBytes <= limit,
              !filename.isEmpty, filename.utf8.count <= 255, filename != ".", filename != "..",
              !filename.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 || $0 == "/" || $0 == "\\" }) else {
            throw ComposerObjectCaptureError.invalidMetadata
        }
        var before = stat()
        guard descriptor >= 0, fstat(descriptor, &before) == 0,
              (before.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG),
              before.st_size >= 0, before.st_size <= maxBytes else { throw ComposerObjectCaptureError.unavailable }
        var bytes = Data(count: Int(before.st_size))
        var offset = 0
        try bytes.withUnsafeMutableBytes { buffer in
            while offset < buffer.count {
                let count = pread(descriptor, buffer.baseAddress!.advanced(by: offset), buffer.count - offset, off_t(offset))
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { throw ComposerObjectCaptureError.changed }
                offset += count
            }
        }
        var after = stat()
        guard fstat(descriptor, &after) == 0,
              (after.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG),
              before.st_dev == after.st_dev, before.st_ino == after.st_ino,
              before.st_size == after.st_size,
              before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec,
              before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec,
              before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec,
              before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec else { throw ComposerObjectCaptureError.changed }
        return ComposerCapturedObject(filename: filename, mime: mime, bytes: bytes,
            sha256: SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined())
    }
}
