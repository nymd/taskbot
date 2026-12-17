import Foundation

/// Subscribes to `GET /api/events` and turns the server's data-only SSE frames into typed
/// `ServerEvent`s. Reconnects with backoff: 1s, doubling to 30s; the delay resets after a stream
/// that delivered a `hello`. Cancelling the consuming task stops the stream and closes the
/// connection.
public struct EventStream: Sendable {
    /// First reconnect delay; doubles on every failed attempt up to `maxDelay`.
    public static let initialDelay: Duration = .seconds(1)
    /// Upper bound of the reconnect backoff.
    public static let maxDelay: Duration = .seconds(30)

    private let baseURL: URL
    private let token: String
    private let session: URLSession

    /// - Parameter baseURL: e.g. `https://office.example.ts.net`; `/api/events` is appended.
    /// - Parameter token: a session token, sent as a bearer credential; never logged.
    public init(baseURL: URL, token: String, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.token = token
        self.session = session
    }

    /// The live stream of typed server events. Ends only when the stream itself finishes or the
    /// server returns a non-success status; cancellation ends it immediately.
    public func events() -> AsyncThrowingStream<ServerEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                await run(continuation: continuation)
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    /// Builds the `GET /api/events` request with the bearer header.
    public func makeRequest() -> URLRequest {
        var urlString = baseURL.absoluteString
        if urlString.hasSuffix("/") { urlString.removeLast() }
        urlString += "/api/events"
        var request = URLRequest(url: URL(string: urlString) ?? baseURL)
        request.httpMethod = "GET"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        return request
    }

    private func run(continuation: AsyncThrowingStream<ServerEvent, Error>.Continuation) async {
        var delay = Self.initialDelay
        while !Task.isCancelled {
            // Set by `connect` the moment the connection delivers a `hello`, so a connection
            // that fails after a healthy start still resets the backoff.
            var helloSeen = false
            do {
                try await connect(continuation: continuation, helloSeen: &helloSeen)
            } catch is CancellationError {
                break
            } catch {
                if Task.isCancelled { break }
                // Permanent failures do not deserve a retry storm.
                if case TaskbotError.unauthorized = error {
                    continuation.finish(throwing: error)
                    return
                }
                if case TaskbotError.notFound = error {
                    continuation.finish(throwing: error)
                    return
                }
                if case TaskbotError.server(let status, _) = error, status == 401 || status == 404 {
                    continuation.finish(throwing: error)
                    return
                }
            }
            // A connection that delivered a `hello` was healthy: reset the backoff and reconnect
            // at once. Anything else backs off first, even when the connection ended cleanly.
            if helloSeen {
                delay = Self.initialDelay
            } else {
                try? await Task.sleep(for: delay)
                if Task.isCancelled { break }
                delay = min(delay * 2, Self.maxDelay)
            }
        }
        continuation.finish()
    }

    /// Connects once and relays events until the server closes the stream. Sets `helloSeen` as
    /// soon as the connection delivers a `hello`, even if the connection then fails.
    private func connect(
        continuation: AsyncThrowingStream<ServerEvent, Error>.Continuation,
        helloSeen: inout Bool
    ) async throws {
        let request = makeRequest()
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw TaskbotError.transport("Not an HTTP response")
        }
        switch http.statusCode {
        case 200...299:
            break
        case 401:
            throw TaskbotError.unauthorized
        case 404:
            throw TaskbotError.notFound
        default:
            throw TaskbotError.server(http.statusCode, "Event stream failed with status \(http.statusCode)")
        }
        var parser = SSEParser()
        for try await byte in bytes {
            if Task.isCancelled { throw CancellationError() }
            for message in parser.feed(Data([byte])) {
                guard let json = message.json else { continue }
                guard case .object = json else { continue }
                guard let event = try? JSONDecoder().decode(ServerEvent.self, from: Data(message.data.utf8)) else { continue }
                if case .hello = event {
                    helloSeen = true
                }
                continuation.yield(event)
            }
        }
        // The server closed the stream: the caller reconnects.
    }
}
