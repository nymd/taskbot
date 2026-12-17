import Foundation

/// One past conversation of a bot: `GET /api/bots/:id/conversations` lists these.
/// `title` is null until the server stores an LLM title; `fallbackTitle` is the first
/// human-typed message (or the first message, or "New conversation").
public struct ConversationSummary: Codable, Sendable, Hashable, Equatable {
    public let generation: Int
    public let title: String?
    public let fallbackTitle: String
    public let lastActivityAt: Int
    public let messageCount: Int
    public let current: Bool

    public init(
        generation: Int,
        title: String?,
        fallbackTitle: String,
        lastActivityAt: Int,
        messageCount: Int,
        current: Bool
    ) {
        self.generation = generation
        self.title = title
        self.fallbackTitle = fallbackTitle
        self.lastActivityAt = lastActivityAt
        self.messageCount = messageCount
        self.current = current
    }

    /// What the UI shows: the stored title, else the fallback.
    public var displayTitle: String {
        title ?? fallbackTitle
    }

    private enum CodingKeys: String, CodingKey {
        case generation
        case title
        case fallbackTitle
        case lastActivityAt
        case messageCount
        case current
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        generation = try c.decode(Int.self, forKey: .generation)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        fallbackTitle = (try c.decodeIfPresent(String.self, forKey: .fallbackTitle)) ?? ""
        lastActivityAt = try c.decode(Int.self, forKey: .lastActivityAt)
        messageCount = try c.decode(Int.self, forKey: .messageCount)
        current = try c.decode(Bool.self, forKey: .current)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(generation, forKey: .generation)
        if let title {
            try c.encode(title, forKey: .title)
        } else {
            try c.encodeNil(forKey: .title)
        }
        try c.encode(fallbackTitle, forKey: .fallbackTitle)
        try c.encode(lastActivityAt, forKey: .lastActivityAt)
        try c.encode(messageCount, forKey: .messageCount)
        try c.encode(current, forKey: .current)
    }
}

public struct ConversationsResponse: Codable, Sendable, Hashable, Equatable {
    public let conversations: [ConversationSummary]

    public init(conversations: [ConversationSummary]) {
        self.conversations = conversations
    }
}

/// `POST /api/bots/:id/conversations/:generation/open` -> `{ ok, generation }`.
public struct OpenConversationResponse: Codable, Sendable, Hashable, Equatable {
    public let ok: Bool
    public let generation: Int

    public init(ok: Bool, generation: Int) {
        self.ok = ok
        self.generation = generation
    }
}

/// One member of a group chat: `GET /api/rooms/:id/members` lists these.
public struct RoomMember: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let name: String
    public let label: String
    public let avatarShape: AvatarShape
    public let avatarColor: AvatarColor

    public init(id: String, name: String, label: String, avatarShape: AvatarShape, avatarColor: AvatarColor) {
        self.id = id
        self.name = name
        self.label = label
        self.avatarShape = avatarShape
        self.avatarColor = avatarColor
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case name
        case label
        case avatarShape
        case avatarColor
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        label = try c.decode(String.self, forKey: .label)
        avatarShape = (try? c.decode(AvatarShape.self, forKey: .avatarShape)) ?? .unknown
        avatarColor = (try? c.decode(AvatarColor.self, forKey: .avatarColor)) ?? .unknown
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encode(label, forKey: .label)
        try c.encode(avatarShape, forKey: .avatarShape)
        try c.encode(avatarColor, forKey: .avatarColor)
    }
}

public struct RoomMembersResponse: Codable, Sendable, Hashable, Equatable {
    public let members: [RoomMember]

    public init(members: [RoomMember]) {
        self.members = members
    }
}

/// `POST /api/rooms` -> `{ id }`.
public struct CreateRoomResponse: Codable, Sendable, Hashable, Equatable {
    public let id: String

    public init(id: String) {
        self.id = id
    }
}

/// `PUT /api/rooms/:id/members` -> `{ ok, members }` with the new member ids.
public struct SetRoomMembersResponse: Codable, Sendable, Hashable, Equatable {
    public let ok: Bool
    public let members: [String]

    public init(ok: Bool, members: [String]) {
        self.ok = ok
        self.members = members
    }
}