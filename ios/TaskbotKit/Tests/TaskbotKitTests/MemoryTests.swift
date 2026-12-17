import Foundation
import Testing

@testable import TaskbotKit

/// Memory decoding and requests. Members of `StubbedTests` like every stub-using test.
extension StubbedTests {
    private static let memoryJSON = #"{"id":"sm_1","kind":"person","subject":"Alice","text":"Likes tea","status":"active","replacesId":null,"createdAt":1734400000000,"updatedAt":1734500000000,"stale":false}"#

    @Test func memoryDecodesList() async throws {
        let response = try decodeFixture(
            #"{"items":[\#(Self.memoryJSON)]}"#,
            as: MemoryResponse.self
        )
        let item = try #require(response.items.first)
        #expect(item.id == "sm_1")
        #expect(item.kind == .person)
        #expect(item.subject == "Alice")
        #expect(item.text == "Likes tea")
        #expect(item.status == .active)
        #expect(item.replacesId == nil)
        #expect(item.createdAt == 1734400000000)
        #expect(item.updatedAt == 1734500000000)
        #expect(!item.stale)
    }

    @Test func memoryDecodesUnknownEnumsTolerantly() async throws {
        let item = try decodeFixture(
            #"{"id":"sm_1","kind":"alien","subject":"","text":"t","status":"weird","replacesId":"sm_2","createdAt":1,"updatedAt":2}"#,
            as: SharedMemory.self
        )
        #expect(item.kind == .unknown)
        #expect(item.status == .unknown)
        #expect(item.replacesId == "sm_2")
        #expect(item.subject == "")
        #expect(!item.stale)
    }

    @Test func memoryListsMemories() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"items":[\#(Self.memoryJSON)]}"#)
            let client = makeStubClient()
            let items = try await client.memories()
            #expect(items.first?.id == "sm_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/shared-memory")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func memoryCreateSendsKindSubjectAndText() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"item":\#(Self.memoryJSON)}"#)
            let client = makeStubClient()
            let item = try await client.createMemory(kind: .person, subject: "Alice", text: "Likes tea")
            #expect(item.id == "sm_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/shared-memory")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body) as? [String: String]
            #expect(object?["kind"] == "person")
            #expect(object?["subject"] == "Alice")
            #expect(object?["text"] == "Likes tea")
        }
    }

    @Test func memoryPatchSendsOnlySetFields() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"item":\#(Self.memoryJSON)}"#)
            StubURLProtocol.enqueue(json: #"{"item":\#(Self.memoryJSON)}"#)
            let client = makeStubClient()
            _ = try await client.updateMemory(id: "sm_1", patch: SharedMemoryPatch(status: .outdated))
            _ = try await client.updateMemory(id: "sm_1", patch: SharedMemoryPatch(kind: .project, subject: "S", text: "T"))
            #expect(StubURLProtocol.requests.count == 2)
            let firstBody = StubURLProtocol.bodies.count > 0 ? StubURLProtocol.bodies[0] : Data()
            let first = try JSONSerialization.jsonObject(with: firstBody) as? [String: Any]
            #expect(first?["status"] as? String == "outdated")
            #expect(Set((first ?? [:]).keys) == ["status"])
            let secondBody = StubURLProtocol.bodies.count > 1 ? StubURLProtocol.bodies[1] : Data()
            let second = try JSONSerialization.jsonObject(with: secondBody) as? [String: Any]
            #expect(second?["kind"] as? String == "project")
            #expect(second?["text"] as? String == "T")
            #expect(Set((second ?? [:]).keys) == ["kind", "subject", "text"])
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/shared-memory/sm_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func memoryDeleteDeletesMemoryRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteMemory(id: "sm_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/shared-memory/sm_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }
}
