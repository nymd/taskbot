import Foundation

/// Where a memory came from. Unknown values decode to `.unknown` and are never sent back.
public enum BotMemorySource: String, Codable, Sendable, Hashable {
    case chat
    case learned
    case meeting
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// One thing the bot remembers about the user (the server calls these "memories").
public struct BotMemory: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let botId: String
    public let text: String
    public let createdAt: Int
    /// The server's `toMemory` maps anything unrecognised to "chat".
    public let source: BotMemorySource

    public init(id: String, botId: String, text: String, createdAt: Int, source: BotMemorySource = .chat) {
        self.id = id
        self.botId = botId
        self.text = text
        self.createdAt = createdAt
        self.source = source
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case botId
        case text
        case createdAt
        case source
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        botId = try c.decode(String.self, forKey: .botId)
        text = try c.decode(String.self, forKey: .text)
        createdAt = try c.decode(Int.self, forKey: .createdAt)
        source = (try? c.decode(BotMemorySource.self, forKey: .source)) ?? .chat
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(botId, forKey: .botId)
        try c.encode(text, forKey: .text)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(source, forKey: .source)
    }
}

/// A step-by-step how-to the bot follows for specific jobs.
public struct BotSkill: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let botId: String
    public let name: String
    public let description: String
    public let body: String
    public let createdAt: Int
    public let updatedAt: Int

    public init(id: String, botId: String, name: String, description: String, body: String, createdAt: Int, updatedAt: Int) {
        self.id = id
        self.botId = botId
        self.name = name
        self.description = description
        self.body = body
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

/// The `GET /bots/:id/settings` bundle. Routines belong to another screen and are not decoded here.
public struct BotSettingsResponse: Codable, Sendable, Hashable, Equatable {
    public let memories: [BotMemory]
    public let skills: [BotSkill]

    public init(memories: [BotMemory], skills: [BotSkill]) {
        self.memories = memories
        self.skills = skills
    }
}

/// A file under the bot's library folder on its computer.
public struct BotFile: Codable, Sendable, Hashable, Equatable {
    public let name: String
    public let size: Int
    public let modifiedAt: Int
    public let isDir: Bool

    public init(name: String, size: Int, modifiedAt: Int, isDir: Bool) {
        self.name = name
        self.size = size
        self.modifiedAt = modifiedAt
        self.isDir = isDir
    }
}

/// `GET /bots/:id/files`: HTTP 200 even when the listing errored; `error` carries the detail.
public enum BotFileListingStatus: String, Codable, Sendable, Hashable {
    case ok
    case asleep
    case error
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public struct BotFileListing: Codable, Sendable, Hashable, Equatable {
    public let status: BotFileListingStatus
    public let path: String
    public let files: [BotFile]
    public let error: String?

    public init(status: BotFileListingStatus, path: String, files: [BotFile], error: String? = nil) {
        self.status = status
        self.path = path
        self.files = files
        self.error = error
    }
}

/// The fields the General tab edits; `nil` means "leave unchanged" in a PATCH.
public struct BotPatch: Codable, Sendable, Hashable, Equatable {
    public var name: String?
    public var label: String?
    public var description: String?
    public var instructions: String?
    public var avatarShape: AvatarShape?
    public var avatarColor: AvatarColor?
    public var effort: BotEffort?
    public var mode: BotMode?

    public init(
        name: String? = nil,
        label: String? = nil,
        description: String? = nil,
        instructions: String? = nil,
        avatarShape: AvatarShape? = nil,
        avatarColor: AvatarColor? = nil,
        effort: BotEffort? = nil,
        mode: BotMode? = nil
    ) {
        self.name = name
        self.label = label
        self.description = description
        self.instructions = instructions
        self.avatarShape = avatarShape
        self.avatarColor = avatarColor
        self.effort = effort
        self.mode = mode
    }
}

public struct BotEnvelope: Codable, Sendable, Hashable, Equatable {
    public let bot: Bot

    public init(bot: Bot) {
        self.bot = bot
    }
}

public struct BotSkillEnvelope: Codable, Sendable, Hashable, Equatable {
    public let skill: BotSkill

    public init(skill: BotSkill) {
        self.skill = skill
    }
}

public struct BotDownloadResponse: Codable, Sendable, Hashable, Equatable {
    public let url: String

    public init(url: String) {
        self.url = url
    }
}
