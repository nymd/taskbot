import Foundation
import Testing

@testable import TaskbotKit

/// Documents decoding and requests. Members of `StubbedTests` like every stub-using test.
extension StubbedTests {
    private static let summaryJSON = #"{"id":"dlv_1","title":"Plan","latestVersion":2,"latestStatus":"proposed","updatedAt":1734600000000}"#

    private static let versionJSON = ##"{"version":2,"title":"Plan","text":"# Plan\n\n- one","origin":"routine","status":"proposed","createdAt":1734500000000}"##

    @Test func documentsDecodesList() async throws {
        let response = try decodeFixture(
            #"{"items":[\#(Self.summaryJSON)]}"#,
            as: DocumentsResponse.self
        )
        let item = try #require(response.items.first)
        #expect(item.id == "dlv_1")
        #expect(item.title == "Plan")
        #expect(item.latestVersion == 2)
        #expect(item.latestStatus == .proposed)
        #expect(item.updatedAt == 1734600000000)
    }

    @Test func documentsDecodesDetail() async throws {
        let response = try decodeFixture(
            #"{"item":\#(Self.summaryJSON),"versions":[\#(Self.versionJSON)]}"#,
            as: DeliverableDetailResponse.self
        )
        #expect(response.item.id == "dlv_1")
        let version = try #require(response.versions.first)
        #expect(version.version == 2)
        #expect(version.text == "# Plan\n\n- one")
        #expect(version.origin == .routine)
        #expect(version.status == .proposed)
        #expect(version.createdAt == 1734500000000)
    }

    @Test func documentsDecodesUnknownEnumsTolerantly() async throws {
        let response = try decodeFixture(
            #"{"id":"dlv_1","title":"T","latestVersion":1,"latestStatus":"mystery","updatedAt":1}"#,
            as: DeliverableSummary.self
        )
        #expect(response.latestStatus == .unknown)
        let version = try decodeFixture(
            #"{"version":1,"title":"T","text":"x","origin":"alien","status":"weird","createdAt":1}"#,
            as: DeliverableVersion.self
        )
        #expect(version.origin == .unknown)
        #expect(version.status == .unknown)
    }

    @Test func documentsListsDeliverables() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"items":[\#(Self.summaryJSON)]}"#)
            let client = makeStubClient()
            let items = try await client.documents()
            #expect(items.first?.id == "dlv_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/deliverables")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func documentsGetsDetail() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"item":\#(Self.summaryJSON),"versions":[\#(Self.versionJSON)]}"#)
            let client = makeStubClient()
            let detail = try await client.document(id: "dlv 1")
            #expect(detail.item.id == "dlv_1")
            #expect(detail.versions.first?.version == 2)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.absoluteString.hasSuffix("/api/deliverables/dlv%201") == true)
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func documentsAcceptPostsToAcceptRouteWithoutBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.acceptDocumentVersion(id: "dlv_1", version: 3)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/deliverables/dlv_1/versions/3/accept")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
            #expect((StubURLProtocol.bodies.first ?? Data()).isEmpty)
        }
    }

    @Test func documentsDeleteDeletesDocumentRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteDocument(id: "dlv_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/deliverables/dlv_1")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func documentsMissingDetailBecomesNotFoundError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 404, json: #"{"error":"not found"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.notFound) {
                _ = try await client.document(id: "dlv_1")
            }
        }
    }
}
