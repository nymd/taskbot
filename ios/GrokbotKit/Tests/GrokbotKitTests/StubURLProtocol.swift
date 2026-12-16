import Foundation
import Testing

@testable import GrokbotKit

/// A URLProtocol stub that records every request it sees and answers with a canned response.
/// Register it on a dedicated `URLSessionConfiguration` before building the client.
final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    struct Route {
        let status: Int
        let json: String
        let headers: [String: String]
    }

    nonisolated(unsafe) static var routes: [Route] = []
    nonisolated(unsafe) static var requests: [URLRequest] = []
    nonisolated(unsafe) static var bodies: [Data] = []
    nonisolated(unsafe) static var transportError: Error?

    static func reset() {
        routes = []
        requests = []
        bodies = []
        transportError = nil
    }

    static func enqueue(status: Int = 200, json: String = "{}", headers: [String: String] = ["Content-Type": "application/json"]) {
        routes.append(Route(status: status, json: json, headers: headers))
    }

    static func makeSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: configuration)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let protocolSelf = self
        let capturedBody: Data
        if let body = request.httpBody {
            capturedBody = body
        } else if let stream = request.httpBodyStream {
            capturedBody = Self.drain(stream)
        } else {
            capturedBody = Data()
        }
        Self.requests.append(request)
        Self.bodies.append(capturedBody)
        if let error = Self.transportError {
            protocolSelf.client?.urlProtocol(protocolSelf, didFailWithError: error)
            return
        }
        let route = Self.routes.isEmpty
            ? Route(status: 200, json: "{}", headers: ["Content-Type": "application/json"])
            : Self.routes.removeFirst()
        let response = HTTPURLResponse(
            url: request.url ?? URL(string: "https://example.invalid")!,
            statusCode: route.status,
            httpVersion: "HTTP/1.1",
            headerFields: route.headers
        )!
        protocolSelf.client?.urlProtocol(protocolSelf, didReceive: response, cacheStoragePolicy: .notAllowed)
        protocolSelf.client?.urlProtocol(protocolSelf, didLoad: Data(route.json.utf8))
        protocolSelf.client?.urlProtocolDidFinishLoading(protocolSelf)
    }

    override func stopLoading() {}

    private static func drain(_ stream: InputStream) -> Data {
        stream.open()
        var data = Data()
        let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: 4096)
        while stream.hasBytesAvailable {
            let read = stream.read(buffer, maxLength: 4096)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        buffer.deallocate()
        stream.close()
        return data
    }
}

/// Builds a client whose session routes through `StubURLProtocol`.
func makeStubClient(token: String = "test-token-123") -> GrokbotClient {
    GrokbotClient(baseURL: URL(string: "https://office.example.ts.net")!, token: token, session: StubURLProtocol.makeSession())
}

/// Decodes JSON inline in the test file into `T`.
func decodeFixture<T: Decodable>(_ json: String, as: T.Type, file: StaticString = #filePath, line: Int = #line) throws -> T {
    do {
        return try JSONDecoder().decode(T.self, from: Data(json.utf8))
    } catch {
        Issue.record("Decoding failed: \(error)")
        throw error
    }
}
