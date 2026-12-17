import Foundation

public enum AvatarShape: String, Codable, Sendable, Hashable {
    case blob
    case pebble
    case bean
    case egg
    case squircle
    case tablet
    case capsule
    case cylinder
    case hex
    case gem
    case crystal
    case wedge
    case shield
    case dome
    case arch
    case cloud
    case teardrop
    case leaf
    case square
    case sparkle
    case clover
    case flower
    case heart
    case house
    case star

    /// A shape this build does not know yet.
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public enum AvatarColor: String, Codable, Sendable, Hashable {
    case black
    case brown
    case red
    case orange
    case yellow
    case green
    case cyan
    case blue
    case violet
    case magenta
    case gray

    /// A color this build does not know yet.
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public enum BotMode: String, Codable, Sendable, Hashable {
    case personal
    case teammate
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// 'room' = group chat: members answer instead of the bot itself.
public enum BotKind: String, Codable, Sendable, Hashable {
    case agent
    case room
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public enum BotEffort: String, Codable, Sendable, Hashable {
    case low
    case medium
    case high
    case xhigh
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public struct Bot: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let name: String
    public let label: String
    public let description: String
    public let instructions: String
    public let avatarShape: AvatarShape
    public let avatarColor: AvatarColor
    public let mode: BotMode
    public let isPrimary: Bool
    /// Older servers omit `kind`; those bots are single agents.
    public let kind: BotKind?
    public let pinned: Bool
    public let effort: BotEffort
    public let voice: String
    public let voiceSpeed: Double
    public let voiceLanguage: String
    public let generation: Int
    public let unread: Int
    public let lastPreview: String?
    public let lastActivityAt: Int
    public let createdAt: Int
    /// Only channel threads carry a live state; the `/bots` list omits it.
    public let live: LiveState?

    public init(
        id: String,
        name: String,
        label: String,
        description: String,
        instructions: String,
        avatarShape: AvatarShape,
        avatarColor: AvatarColor,
        mode: BotMode,
        isPrimary: Bool,
        kind: BotKind?,
        pinned: Bool,
        effort: BotEffort,
        voice: String,
        voiceSpeed: Double,
        voiceLanguage: String,
        generation: Int,
        unread: Int,
        lastPreview: String?,
        lastActivityAt: Int,
        createdAt: Int,
        live: LiveState? = nil
    ) {
        self.id = id
        self.name = name
        self.label = label
        self.description = description
        self.instructions = instructions
        self.avatarShape = avatarShape
        self.avatarColor = avatarColor
        self.mode = mode
        self.isPrimary = isPrimary
        self.kind = kind
        self.pinned = pinned
        self.effort = effort
        self.voice = voice
        self.voiceSpeed = voiceSpeed
        self.voiceLanguage = voiceLanguage
        self.generation = generation
        self.unread = unread
        self.lastPreview = lastPreview
        self.lastActivityAt = lastActivityAt
        self.createdAt = createdAt
        self.live = live
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case name
        case label
        case description
        case instructions
        case avatarShape
        case avatarColor
        case mode
        case isPrimary
        case kind
        case pinned
        case effort
        case voice
        case voiceSpeed
        case voiceLanguage
        case generation
        case unread
        case lastPreview
        case lastActivityAt
        case createdAt
        case live
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        label = try c.decode(String.self, forKey: .label)
        description = try c.decode(String.self, forKey: .description)
        instructions = try c.decode(String.self, forKey: .instructions)
        avatarShape = (try? c.decode(AvatarShape.self, forKey: .avatarShape)) ?? .unknown
        avatarColor = (try? c.decode(AvatarColor.self, forKey: .avatarColor)) ?? .unknown
        mode = (try? c.decode(BotMode.self, forKey: .mode)) ?? .unknown
        isPrimary = try c.decode(Bool.self, forKey: .isPrimary)
        kind = try c.decodeIfPresent(BotKind.self, forKey: .kind)
        pinned = try c.decode(Bool.self, forKey: .pinned)
        effort = (try? c.decode(BotEffort.self, forKey: .effort)) ?? .unknown
        voice = try c.decode(String.self, forKey: .voice)
        voiceSpeed = try c.decode(Double.self, forKey: .voiceSpeed)
        voiceLanguage = try c.decode(String.self, forKey: .voiceLanguage)
        generation = try c.decode(Int.self, forKey: .generation)
        unread = try c.decode(Int.self, forKey: .unread)
        lastPreview = try c.decodeIfPresent(String.self, forKey: .lastPreview)
        lastActivityAt = try c.decode(Int.self, forKey: .lastActivityAt)
        createdAt = try c.decode(Int.self, forKey: .createdAt)
        live = try c.decodeIfPresent(LiveState.self, forKey: .live)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encode(label, forKey: .label)
        try c.encode(description, forKey: .description)
        try c.encode(instructions, forKey: .instructions)
        try c.encode(avatarShape, forKey: .avatarShape)
        try c.encode(avatarColor, forKey: .avatarColor)
        try c.encode(mode, forKey: .mode)
        try c.encode(isPrimary, forKey: .isPrimary)
        try c.encodeIfPresent(kind, forKey: .kind)
        try c.encode(pinned, forKey: .pinned)
        try c.encode(effort, forKey: .effort)
        try c.encode(voice, forKey: .voice)
        try c.encode(voiceSpeed, forKey: .voiceSpeed)
        try c.encode(voiceLanguage, forKey: .voiceLanguage)
        try c.encode(generation, forKey: .generation)
        try c.encode(unread, forKey: .unread)
        try c.encodeIfPresent(lastPreview, forKey: .lastPreview)
        try c.encode(lastActivityAt, forKey: .lastActivityAt)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encodeIfPresent(live, forKey: .live)
    }
}

public struct BotsResponse: Codable, Sendable, Hashable, Equatable {
    public let bots: [Bot]
    public let live: [LiveState]

    public init(bots: [Bot], live: [LiveState]) {
        self.bots = bots
        self.live = live
    }
}
