import Foundation

public enum TaskbotError: Error, Equatable {
    /// The token is missing, rejected or expired (HTTP 401).
    case unauthorized
    /// The bot, task, approval or item does not exist (HTTP 404).
    case notFound
    /// HTTP 409, with the server's message.
    case conflict(String)
    /// Any other non-2xx status, with the server's message.
    case server(Int, String)
    /// The response body did not match the expected shape.
    case decoding(String)
    /// The request could not be completed (no network, TLS failure, timeout, ...).
    case transport(String)
}

public struct OkResponse: Codable, Sendable, Hashable, Equatable {
    public let ok: Bool

    public init(ok: Bool) {
        self.ok = ok
    }
}
