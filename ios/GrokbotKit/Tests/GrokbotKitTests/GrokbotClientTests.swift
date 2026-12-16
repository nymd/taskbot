import Foundation
import Testing

@testable import GrokbotKit

/// Request building and error mapping through a URLProtocol stub. These tests share the stub's
/// static state with the event-stream tests, so they are members of the same `.serialized`
/// `StubbedTests` suite (declared in EventStreamTests.swift).
extension StubbedTests {
    @Test func requestPathMethodAndBearerHeader() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"bots":[],"live":[]}"#)
            let client = makeStubClient()
            _ = try await client.bots()
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.url?.path == "/api/bots")
            #expect(request.httpMethod == "GET")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func unauthorizedBecomesUnauthorizedError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 401, json: #"{"error":"unauthenticated"}"#)
            let client = makeStubClient()
            await #expect(throws: GrokbotError.unauthorized) {
                _ = try await client.tasks()
            }
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.url?.path == "/api/tasks")
        }
    }

    @Test func notFoundBecomesNotFoundError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 404, json: #"{"error":"not found"}"#)
            let client = makeStubClient()
            await #expect(throws: GrokbotError.notFound) {
                _ = try await client.approval(id: "apr_missing")
            }
        }
    }

    @Test func conflictCarriesServerMessage() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"already running"}"#)
            let client = makeStubClient()
            await #expect(throws: GrokbotError.conflict("already running")) {
                _ = try await client.completeTask(id: "tsk_1")
            }
        }
    }

    @Test func otherErrorsCarryStatusAndMessage() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 503, json: #"{"error":"down"}"#)
            let client = makeStubClient()
            await #expect(throws: GrokbotError.server(503, "down")) {
                _ = try await client.bots()
            }
        }
    }

    @Test func badBodyBecomesDecodingError() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"nope":true}"#)
            let client = makeStubClient()
            do {
                _ = try await client.bots()
                Issue.record("Expected a decoding error")
            } catch GrokbotError.decoding {
                // expected
            }
        }
    }

    @Test func sendMessageSendsJsonBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"row":{"botId":"bot_1","generation":1,"seq":1,"updatedSeq":1,"kind":"message","body":{"type":"message","role":"user","text":"hi"},"createdAt":1}}"#)
            let client = makeStubClient()
            let row = try await client.sendMessage(botId: "bot_1", text: "hi")
            #expect(row.seq == 1)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/bots/bot_1/messages")
            #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
            let body = StubURLProtocol.bodies.first ?? Data()
            #expect(!body.isEmpty)
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["text"] == "hi")
        }
    }

    @Test func taskAreaPatchSendsAreaOrNull() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.setTaskArea(id: "tsk_1", area: .work)
            try await client.setTaskArea(id: "tsk_2", area: nil)
            #expect(StubURLProtocol.requests.count == 2)
            let firstBody = StubURLProtocol.bodies.count > 0 ? StubURLProtocol.bodies[0] : Data()
            #expect(!firstBody.isEmpty)
            let first = try JSONSerialization.jsonObject(with: firstBody)
            #expect((first as? [String: String])?["area"] == "work")
            let secondBody = StubURLProtocol.bodies.count > 1 ? StubURLProtocol.bodies[1] : Data()
            #expect(!secondBody.isEmpty)
            let second = try JSONSerialization.jsonObject(with: secondBody)
            #expect((second as? [String: Any])?["area"] is NSNull)
        }
    }

    @Test func approvalDecisionBody() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.decideApproval(id: "apr_1", decision: .always)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/approvals/apr_1")
            let body = StubURLProtocol.bodies.first ?? Data()
            #expect(!body.isEmpty)
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["decision"] == "always")
        }
    }

    @Test func inboxUpdateReturnsItem() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"item":{"id":"inb_1","botId":null,"kind":"decision","priority":"normal","title":"T","body":"","recommendation":"","source":"","dedupeKey":"","dueAt":null,"status":"snoozed","snoozedUntil":1734600000000,"area":null,"createdAt":1,"updatedAt":2}}"#)
            let client = makeStubClient()
            let item = try await client.updateInboxItem(id: "inb_1", status: .snoozed, snoozedUntil: 1734600000000)
            #expect(item.status == .snoozed)
            #expect(item.snoozedUntil == 1734600000000)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/inbox/inb_1")
        }
    }

    @Test func transportErrorBecomesTransportError() async throws {
        try await withStub {
            StubURLProtocol.transportError = URLError(.notConnectedToInternet)
            let client = makeStubClient()
            do {
                _ = try await client.bots()
                Issue.record("Expected a transport error")
            } catch GrokbotError.transport {
                // expected
            }
        }
    }

    @Test func makeRequestExposesPathAndHeader() throws {
        let client = GrokbotClient(baseURL: URL(string: "https://office.example.ts.net")!, token: "tok")
        let request = try client.makeRequest(path: "/bots/bot_1/rows", method: "GET")
        #expect(request.url?.absoluteString == "https://office.example.ts.net/api/bots/bot_1/rows")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer tok")
        #expect(request.httpMethod == "GET")
    }
}
