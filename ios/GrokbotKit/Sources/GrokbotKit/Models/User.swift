import Foundation

/// `GET /api/auth/me` never fails with 401; it answers `{ "user": User | null, "devLogin": Bool }`.
public struct User: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let email: String
    public let name: String
    public let avatarUrl: String?

    public init(id: String, email: String, name: String, avatarUrl: String?) {
        self.id = id
        self.email = email
        self.name = name
        self.avatarUrl = avatarUrl
    }
}

/// Which side of the user's life an item belongs to.
public enum Area: String, Codable, Sendable, Hashable {
    case work
    case personal
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public struct MeResponse: Codable, Sendable, Hashable, Equatable {
    public let user: User?
    public let devLogin: Bool

    public init(user: User?, devLogin: Bool) {
        self.user = user
        self.devLogin = devLogin
    }
}
