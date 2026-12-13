import Foundation

@main struct PrivateMemoryProjectionTests {
    static func main() throws {
        let scope: [String: Any] = ["principal_id":"11111111-1111-4111-8111-111111111111",
            "environment_id":"22222222-2222-4222-8222-222222222222", "project_id":"33333333-3333-4333-8333-333333333333"]
        let revoked = try HarnessPrivateMemoryProjection(scope)
        revoked.discard()
        do { _ = try revoked.read(scope: scope); fatalError("revocation retained state") } catch {}
        let projection = try HarnessPrivateMemoryProjection(scope)
        let note: [String: Any] = ["namespace": ["environment_id":scope["environment_id"] as Any,
            "project_id":scope["project_id"] as Any, "thread_id":NSNull(), "schema_version":2, "note_revision":1],
            "content":"fixture", "revision":1]
        let page: [String: Any] = ["snapshot_id":"55555555-5555-4555-8555-555555555555",
            "revision":0, "as_of_seq":0, "notes":[note], "next_cursor":"cursor"]
        try projection.begin(page, scope: scope)
        do { try projection.batch(0, [[:]], scope: scope); fatalError("invalid batch accepted") } catch {}
        do { try projection.append(page, "cursor", scope: scope); fatalError("pending snapshot survived invalid batch") } catch {}
        var foreign = scope; foreign["project_id"] = "44444444-4444-4444-8444-444444444444"
        do { _ = try projection.read(scope: foreign); fatalError("foreign scope accepted") } catch {}
        do { _ = try projection.read(scope: scope); fatalError("discarded projection remained readable") } catch {}
    }
}
