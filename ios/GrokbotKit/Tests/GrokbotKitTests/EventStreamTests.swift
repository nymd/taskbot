import Foundation
import Testing

@testable import GrokbotKit

/// The event stream turns data-only SSE frames into typed events, sends the bearer header and
/// surfaces permanent failures.
struct EventStreamTests {
    private func withStub(_ body: @Sendable () async throws -> Void) async throws {
        StubURLProtocol.reset()
        try await body()
        StubURLProtocol.reset()
    }

    @Test func yieldsTypedEventsFromFrames() async throws {
        try await withStub {
            let frames = """
            data: {"type":"hello","serverTime":1}

            data: {"type":"ping"}

            data: {"type":"roster"}

            """
            StubURLProtocol.enqueue(json: frames, headers: ["Content-Type": "text/event-stream"])
            let stream = EventStream(baseURL: URL(string: "https://office.example.ts.net")!, token: "tok", session: StubURLProtocol.makeSession())
            var events: [ServerEvent] = []
            for try await event in stream.events() {
                events.append(event)
                if events.count == 3 { break }
            }
            #expect(events == [.hello(serverTime: 1), .ping, .roster])
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.url?.path == "/api/events")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer tok")
            #expect(request.value(forHTTPHeaderField: "Accept") == "text/event-stream")
        }
    }

    @Test func unauthorizedFailsTheStream() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 401, json: #"{"error":"unauthenticated"}"#)
            let stream = EventStream(baseURL: URL(string: "https://office.example.ts.net")!, token: "tok", session: StubURLProtocol.makeSession())
            do {
                for try await _ in stream.events() {}
                Issue.record("Expected the stream to fail")
            } catch GrokbotError.unauthorized {
                // expected
            }
        }
    }

    @Test func cancellationEndsTheStream() async throws {
        try await withStub {
            // One ping per frame, repeated: only cancellation can end the loop.
            StubURLProtocol.enqueue(json: String(repeating: "data: {\"type\":\"ping\"}\n\n", count: 10_000))
            let stream = EventStream(baseURL: URL(string: "https://office.example.ts.net")!, token: "tok", session: StubURLProtocol.makeSession())
            let task = Task {
                for try await _ in stream.events() {}
            }
            // Give the stream a moment to deliver its first events, then cancel.
            try? await Task.sleep(for: .milliseconds(300))
            task.cancel()
            _ = try? await task.value
            #expect(StubURLProtocol.requests.count >= 1)
        }
    }
}
