import Foundation
import Testing

@testable import TaskbotKit

/// Parent suite for every test that goes through `StubURLProtocol`: the stub keeps its recorded
/// state in statics and Swift Testing runs tests in parallel, so all stub-using tests are members
/// of this one `.serialized` suite and no two of them run at the same time. The time limit turns
/// a hang into a failure instead of stalling the whole run.
@Suite(.serialized, .timeLimit(.minutes(1)))
struct StubbedTests {
    func withStub(_ body: @Sendable () async throws -> Void) async throws {
        StubURLProtocol.reset()
        try await body()
        StubURLProtocol.reset()
    }
}

/// Answers the first request with a `hello` frame and then fails the connection, so a test can
/// exercise a connection that received a `hello` and still threw; later requests succeed.
fileprivate final class HelloThenFailProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var requests: [URLRequest] = []

    static func reset() {
        requests = []
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let protocolSelf = self
        Self.requests.append(request)
        let response = HTTPURLResponse(
            url: request.url ?? URL(string: "https://example.invalid")!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!
        client?.urlProtocol(protocolSelf, didReceive: response, cacheStoragePolicy: .notAllowed)
        if Self.requests.count == 1 {
            client?.urlProtocol(protocolSelf, didLoad: Data("data: {\"type\":\"hello\",\"serverTime\":1}\n\n".utf8))
            // Deliver the failure only after a short delay. URLSession can surface an error before
            // the hello bytes are consumed if both callbacks fire synchronously; the delay lets the
            // stream read and parse the hello first, which is what the test under test relies on.
            let client = self.client
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) {
                client?.urlProtocol(protocolSelf, didFailWithError: URLError(.networkConnectionLost))
            }
        } else {
            client?.urlProtocol(protocolSelf, didLoad: Data("data: {\"type\":\"ping\"}\n\n".utf8))
            client?.urlProtocolDidFinishLoading(protocolSelf)
        }
    }

    override func stopLoading() {}
}

/// The event stream turns data-only SSE frames into typed events, sends the bearer header and
/// surfaces permanent failures.
extension StubbedTests {
    @Test func yieldsTypedEventsFromFrames() async throws {
        try await withStub {
            // Built explicitly: a multi-line string literal strips the newline before its closing
            // quotes, which would leave the last frame without its terminating blank line.
            let frames = "data: {\"type\":\"hello\",\"serverTime\":1}\n\ndata: {\"type\":\"ping\"}\n\ndata: {\"type\":\"roster\"}\n\n"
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
            } catch TaskbotError.unauthorized {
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

    /// Waits until the stub has seen two connection attempts, then returns how long that took.
    private func waitSecondsUntilSecondRequest() async throws -> TimeInterval {
        let start = Date()
        let deadline = Date().addingTimeInterval(10)
        while StubURLProtocol.requests.count < 2, Date() < deadline {
            try? await Task.sleep(for: .milliseconds(25))
        }
        return Date().timeIntervalSince(start)
    }

    @Test func reconnectAfterHelloHappensAtOnce() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: "data: {\"type\":\"hello\",\"serverTime\":1}\n\ndata: {\"type\":\"ping\"}\n\n")
            StubURLProtocol.enqueue(json: "data: {\"type\":\"ping\"}\n\n")
            let stream = EventStream(baseURL: URL(string: "https://office.example.ts.net")!, token: "tok", session: StubURLProtocol.makeSession())
            let consumer = Task {
                for try await _ in stream.events() {
                    if StubURLProtocol.requests.count >= 2 { break }
                }
            }
            let elapsed = try await waitSecondsUntilSecondRequest()
            consumer.cancel()
            _ = try? await consumer.value
            #expect(StubURLProtocol.requests.count >= 2)
            #expect(elapsed < 0.9, "A connection that delivered a hello must reconnect without a delay")
        }
    }

    @Test func cleanEndWithoutHelloBacksOffBeforeReconnecting() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: "data: {\"type\":\"ping\"}\n\n")
            StubURLProtocol.enqueue(json: "data: {\"type\":\"ping\"}\n\n")
            let stream = EventStream(baseURL: URL(string: "https://office.example.ts.net")!, token: "tok", session: StubURLProtocol.makeSession())
            let consumer = Task {
                for try await _ in stream.events() {
                    if StubURLProtocol.requests.count >= 2 { break }
                }
            }
            let elapsed = try await waitSecondsUntilSecondRequest()
            consumer.cancel()
            _ = try? await consumer.value
            #expect(StubURLProtocol.requests.count >= 2)
            #expect(elapsed >= 0.9, "A clean end without a hello must back off before reconnecting")
        }
    }

    @Test func helloThenAnErrorResetsTheBackoff() async throws {
        HelloThenFailProtocol.reset()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HelloThenFailProtocol.self]
        let stream = EventStream(baseURL: URL(string: "https://office.example.ts.net")!, token: "tok", session: URLSession(configuration: configuration))
        let consumer = Task {
            for try await _ in stream.events() {
                if HelloThenFailProtocol.requests.count >= 2 { break }
            }
        }
        let start = Date()
        let deadline = Date().addingTimeInterval(10)
        while HelloThenFailProtocol.requests.count < 2, Date() < deadline {
            try? await Task.sleep(for: .milliseconds(25))
        }
        let elapsed = Date().timeIntervalSince(start)
        consumer.cancel()
        _ = try? await consumer.value
        #expect(HelloThenFailProtocol.requests.count >= 2)
        // The stub delivers the hello, then fails the connection after a 0.2s delay. Without the
        // reset, `EventStream` would sleep for its full backoff (`initialDelay`, 1s) before
        // reconnecting, so the second request would arrive at least ~1.2s in. With the reset there
        // is no sleep: the elapsed time is just the stub's delay plus overhead. The bound sits
        // below that 1.2s floor and above what a reset can take even on a loaded machine, so a
        // missing hello still fails it.
        #expect(elapsed < 0.8, "A connection that delivered a hello must reset the backoff even when it then fails")
    }
}