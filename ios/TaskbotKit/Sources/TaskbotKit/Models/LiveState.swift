import Foundation

/// What the bot is doing right now, for the spinner and the "waiting on you" banner.
public enum ActivityKind: String, Codable, Sendable, Hashable {
    case thinking
    case working
    case searchingWeb = "searching_web"
    case readingWeb = "reading_web"
    case browsingWeb = "browsing_web"
    case onItsComputer = "on_its_computer"
    case runningCommands = "running_commands"
    case waitingOnCommand = "waiting_on_command"
    case messagingNamed = "messaging_named"
    case connectingService = "connecting_service"
    case waitingForYou = "waiting_for_you"
    case draftingFile = "drafting_file"
    case remembering
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public struct LiveActivity: Codable, Sendable, Hashable, Equatable {
    public let kind: ActivityKind
    public let detail: String?
    public let since: Int

    public init(kind: ActivityKind, detail: String?, since: Int) {
        self.kind = kind
        self.detail = detail
        self.since = since
    }

    private enum CodingKeys: String, CodingKey {
        case kind
        case detail
        case since
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = (try? c.decode(ActivityKind.self, forKey: .kind)) ?? .unknown
        detail = try c.decodeIfPresent(String.self, forKey: .detail)
        since = try c.decode(Int.self, forKey: .since)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(kind, forKey: .kind)
        try c.encodeIfPresent(detail, forKey: .detail)
        try c.encode(since, forKey: .since)
    }
}

public struct LiveAwaiting: Codable, Sendable, Hashable, Equatable {
    public let reason: String
    public let since: Int

    public init(reason: String, since: Int) {
        self.reason = reason
        self.since = since
    }
}

public struct LiveState: Codable, Sendable, Hashable, Equatable {
    public let botId: String
    public let isRunning: Bool
    public let activity: LiveActivity?
    public let awaiting: LiveAwaiting?
    public let startedAt: Int?

    public init(botId: String, isRunning: Bool, activity: LiveActivity?, awaiting: LiveAwaiting?, startedAt: Int?) {
        self.botId = botId
        self.isRunning = isRunning
        self.activity = activity
        self.awaiting = awaiting
        self.startedAt = startedAt
    }
}
