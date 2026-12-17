import Foundation

/// The user's answer to a channel's first-message greeting prompt.
public enum GreetingChoice: String, Codable, Sendable, Hashable {
    case yes
    case no
    case later
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// A shared conversation space. The server never sends a channel without its thread bot.
public struct Channel: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let name: String
    public let slug: String
    public let icon: String
    public let color: String
    public let purpose: String
    public let unread: Bool
    public let greetingPending: Bool
    public let createdAt: Int
    public let thread: Bot

    public init(
        id: String,
        name: String,
        slug: String,
        icon: String,
        color: String,
        purpose: String,
        unread: Bool,
        greetingPending: Bool,
        createdAt: Int,
        thread: Bot
    ) {
        self.id = id
        self.name = name
        self.slug = slug
        self.icon = icon
        self.color = color
        self.purpose = purpose
        self.unread = unread
        self.greetingPending = greetingPending
        self.createdAt = createdAt
        self.thread = thread
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case name
        case slug
        case icon
        case color
        case purpose
        case unread
        case greetingPending
        case createdAt
        case thread
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        slug = try c.decode(String.self, forKey: .slug)
        icon = try c.decode(String.self, forKey: .icon)
        color = try c.decode(String.self, forKey: .color)
        purpose = try c.decode(String.self, forKey: .purpose)
        unread = try c.decode(Bool.self, forKey: .unread)
        greetingPending = try c.decode(Bool.self, forKey: .greetingPending)
        createdAt = try c.decode(Int.self, forKey: .createdAt)
        thread = try c.decode(Bot.self, forKey: .thread)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encode(slug, forKey: .slug)
        try c.encode(icon, forKey: .icon)
        try c.encode(color, forKey: .color)
        try c.encode(purpose, forKey: .purpose)
        try c.encode(unread, forKey: .unread)
        try c.encode(greetingPending, forKey: .greetingPending)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(thread, forKey: .thread)
    }
}

public struct ChannelsResponse: Codable, Sendable, Hashable, Equatable {
    public let channels: [Channel]

    public init(channels: [Channel]) {
        self.channels = channels
    }
}

public struct ChannelResponse: Codable, Sendable, Hashable, Equatable {
    public let channel: Channel

    public init(channel: Channel) {
        self.channel = channel
    }
}