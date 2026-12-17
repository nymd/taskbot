import Foundation

/// `GET /api/autonomy` -> `{ paused }`. The pause switch for taskbot's own work.
public struct AutonomyPause: Codable, Sendable, Hashable, Equatable {
    public let paused: Bool

    public init(paused: Bool) {
        self.paused = paused
    }
}

/// Where an autonomous turn came from. `self` marks taskbot's own background work.
public enum AutomationOrigin: String, Codable, Sendable, Hashable {
    case routine
    case selfOrigin = "self"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// What happened to an autonomous tool call.
public enum AutomationDecision: String, Codable, Sendable, Hashable {
    case allow
    case ask
    case block
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// One entry of `GET /api/autonomy/activity`: a tool call an autonomous turn made.
public struct AutomationActivityEntry: Codable, Sendable, Hashable, Equatable {
    public let id: Int
    public let botId: String
    public let botName: String
    public let origin: AutomationOrigin
    public let tool: String
    public let decision: AutomationDecision
    public let at: Int

    public init(id: Int, botId: String, botName: String, origin: AutomationOrigin, tool: String, decision: AutomationDecision, at: Int) {
        self.id = id
        self.botId = botId
        self.botName = botName
        self.origin = origin
        self.tool = tool
        self.decision = decision
        self.at = at
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case botId
        case botName
        case origin
        case tool
        case decision
        case at
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        botId = try c.decode(String.self, forKey: .botId)
        botName = try c.decode(String.self, forKey: .botName)
        origin = (try? c.decode(AutomationOrigin.self, forKey: .origin)) ?? .unknown
        tool = try c.decode(String.self, forKey: .tool)
        decision = (try? c.decode(AutomationDecision.self, forKey: .decision)) ?? .unknown
        at = try c.decode(Int.self, forKey: .at)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(botId, forKey: .botId)
        try c.encode(botName, forKey: .botName)
        try c.encode(origin, forKey: .origin)
        try c.encode(tool, forKey: .tool)
        try c.encode(decision, forKey: .decision)
        try c.encode(at, forKey: .at)
    }
}

/// `GET /api/autonomy/activity?limit=100` -> `{ activity }`.
public struct AutomationActivityResponse: Codable, Sendable, Hashable, Equatable {
    public let activity: [AutomationActivityEntry]

    public init(activity: [AutomationActivityEntry]) {
        self.activity = activity
    }
}

/// `GET`/`PUT /api/autonomy-budget`: the daily cap on background turns and how many were used.
public struct AutonomyBudget: Codable, Sendable, Hashable, Equatable {
    public let perDay: Int
    public let usedToday: Int

    public init(perDay: Int, usedToday: Int) {
        self.perDay = perDay
        self.usedToday = usedToday
    }
}

/// `GET /api/scanner` and `PUT /api/scanner`, both bare.
public struct AutomationScannerSettings: Codable, Sendable, Hashable, Equatable {
    public let enabled: Bool
    public let intervalMin: Int

    public init(enabled: Bool, intervalMin: Int) {
        self.enabled = enabled
        self.intervalMin = intervalMin
    }
}

/// `POST /api/scanner/now` -> `{ started }`.
public struct AutomationScanStarted: Codable, Sendable, Hashable, Equatable {
    public let started: Bool

    public init(started: Bool) {
        self.started = started
    }
}

/// `GET`/`PUT /api/briefings/settings`; the GET and the PUT answer `{ settings }`.
public struct AutomationBriefingSettings: Codable, Sendable, Hashable, Equatable {
    public let morningEnabled: Bool
    public let morningTime: String
    public let eveningEnabled: Bool
    public let eveningTime: String
    public let weeklyEnabled: Bool
    /// 0 = Sunday .. 6 = Saturday.
    public let weeklyDay: Int
    public let weeklyTime: String
    public let prepEnabled: Bool
    /// Minutes before a meeting, 5..240.
    public let prepLeadMin: Int
    public let conflictsEnabled: Bool
    public let followupEnabled: Bool
    public let timezone: String

    public init(
        morningEnabled: Bool,
        morningTime: String,
        eveningEnabled: Bool,
        eveningTime: String,
        weeklyEnabled: Bool,
        weeklyDay: Int,
        weeklyTime: String,
        prepEnabled: Bool,
        prepLeadMin: Int,
        conflictsEnabled: Bool,
        followupEnabled: Bool,
        timezone: String
    ) {
        self.morningEnabled = morningEnabled
        self.morningTime = morningTime
        self.eveningEnabled = eveningEnabled
        self.eveningTime = eveningTime
        self.weeklyEnabled = weeklyEnabled
        self.weeklyDay = weeklyDay
        self.weeklyTime = weeklyTime
        self.prepEnabled = prepEnabled
        self.prepLeadMin = prepLeadMin
        self.conflictsEnabled = conflictsEnabled
        self.followupEnabled = followupEnabled
        self.timezone = timezone
    }

    private enum CodingKeys: String, CodingKey {
        case morningEnabled
        case morningTime
        case eveningEnabled
        case eveningTime
        case weeklyEnabled
        case weeklyDay
        case weeklyTime
        case prepEnabled
        case prepLeadMin
        case conflictsEnabled
        case followupEnabled
        case timezone
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        morningEnabled = try c.decode(Bool.self, forKey: .morningEnabled)
        morningTime = try c.decode(String.self, forKey: .morningTime)
        eveningEnabled = try c.decode(Bool.self, forKey: .eveningEnabled)
        eveningTime = try c.decode(String.self, forKey: .eveningTime)
        weeklyEnabled = try c.decode(Bool.self, forKey: .weeklyEnabled)
        weeklyDay = try c.decode(Int.self, forKey: .weeklyDay)
        weeklyTime = try c.decode(String.self, forKey: .weeklyTime)
        prepEnabled = try c.decode(Bool.self, forKey: .prepEnabled)
        prepLeadMin = try c.decode(Int.self, forKey: .prepLeadMin)
        conflictsEnabled = try c.decode(Bool.self, forKey: .conflictsEnabled)
        followupEnabled = try c.decode(Bool.self, forKey: .followupEnabled)
        timezone = try c.decode(String.self, forKey: .timezone)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(morningEnabled, forKey: .morningEnabled)
        try c.encode(morningTime, forKey: .morningTime)
        try c.encode(eveningEnabled, forKey: .eveningEnabled)
        try c.encode(eveningTime, forKey: .eveningTime)
        try c.encode(weeklyEnabled, forKey: .weeklyEnabled)
        try c.encode(weeklyDay, forKey: .weeklyDay)
        try c.encode(weeklyTime, forKey: .weeklyTime)
        try c.encode(prepEnabled, forKey: .prepEnabled)
        try c.encode(prepLeadMin, forKey: .prepLeadMin)
        try c.encode(conflictsEnabled, forKey: .conflictsEnabled)
        try c.encode(followupEnabled, forKey: .followupEnabled)
        try c.encode(timezone, forKey: .timezone)
    }
}

/// `GET`/`PUT /api/briefings/settings` -> `{ settings }`.
public struct AutomationBriefingSettingsResponse: Codable, Sendable, Hashable, Equatable {
    public let settings: AutomationBriefingSettings

    public init(settings: AutomationBriefingSettings) {
        self.settings = settings
    }
}

/// `GET`/`PUT /api/checkins`, both bare. At most six times.
public struct AutomationCheckins: Codable, Sendable, Hashable, Equatable {
    public let enabled: Bool
    public let times: [String]
    public let timezone: String

    public init(enabled: Bool, times: [String], timezone: String) {
        self.enabled = enabled
        self.times = times
        self.timezone = timezone
    }

    private enum CodingKeys: String, CodingKey {
        case enabled
        case times
        case timezone
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try c.decode(Bool.self, forKey: .enabled)
        times = try c.decodeIfPresent([String].self, forKey: .times) ?? []
        timezone = try c.decode(String.self, forKey: .timezone)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(enabled, forKey: .enabled)
        try c.encode(times, forKey: .times)
        try c.encode(timezone, forKey: .timezone)
    }
}

/// `GET`/`PUT /api/inbox/settings`, both bare.
public struct AutomationNotificationHours: Codable, Sendable, Hashable, Equatable {
    public let workStart: String
    public let workEnd: String
    public let timezone: String

    public init(workStart: String, workEnd: String, timezone: String) {
        self.workStart = workStart
        self.workEnd = workEnd
        self.timezone = timezone
    }

    private enum CodingKeys: String, CodingKey {
        case workStart
        case workEnd
        case timezone
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        workStart = try c.decode(String.self, forKey: .workStart)
        workEnd = try c.decode(String.self, forKey: .workEnd)
        timezone = try c.decode(String.self, forKey: .timezone)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(workStart, forKey: .workStart)
        try c.encode(workEnd, forKey: .workEnd)
        try c.encode(timezone, forKey: .timezone)
    }
}

/// A recurring job a bot runs on a schedule. `GET /api/bots/:id/routines` -> `{ routines }`.
public struct AutomationRoutine: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let botId: String
    public let name: String
    public let prompt: String
    public let schedule: String
    public let timezone: String
    public let enabled: Bool
    public let nextRunAt: Int?
    public let lastRunAt: Int?
    public let description: String

    public init(
        id: String,
        botId: String,
        name: String,
        prompt: String,
        schedule: String,
        timezone: String,
        enabled: Bool,
        nextRunAt: Int?,
        lastRunAt: Int?,
        description: String
    ) {
        self.id = id
        self.botId = botId
        self.name = name
        self.prompt = prompt
        self.schedule = schedule
        self.timezone = timezone
        self.enabled = enabled
        self.nextRunAt = nextRunAt
        self.lastRunAt = lastRunAt
        self.description = description
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case botId
        case name
        case prompt
        case schedule
        case timezone
        case enabled
        case nextRunAt
        case lastRunAt
        case description
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        botId = try c.decode(String.self, forKey: .botId)
        name = try c.decode(String.self, forKey: .name)
        prompt = try c.decode(String.self, forKey: .prompt)
        schedule = try c.decode(String.self, forKey: .schedule)
        timezone = try c.decode(String.self, forKey: .timezone)
        enabled = try c.decode(Bool.self, forKey: .enabled)
        nextRunAt = try c.decodeIfPresent(Int.self, forKey: .nextRunAt)
        lastRunAt = try c.decodeIfPresent(Int.self, forKey: .lastRunAt)
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(botId, forKey: .botId)
        try c.encode(name, forKey: .name)
        try c.encode(prompt, forKey: .prompt)
        try c.encode(schedule, forKey: .schedule)
        try c.encode(timezone, forKey: .timezone)
        try c.encode(enabled, forKey: .enabled)
        try c.encodeIfPresent(nextRunAt, forKey: .nextRunAt)
        try c.encodeIfPresent(lastRunAt, forKey: .lastRunAt)
        try c.encode(description, forKey: .description)
    }
}

/// `GET /api/bots/:id/routines` -> `{ routines }`.
public struct AutomationRoutinesResponse: Codable, Sendable, Hashable, Equatable {
    public let routines: [AutomationRoutine]

    public init(routines: [AutomationRoutine]) {
        self.routines = routines
    }
}

/// `PATCH /api/routines/:id` -> `{ routine }`.
public struct AutomationRoutineResponse: Codable, Sendable, Hashable, Equatable {
    public let routine: AutomationRoutine

    public init(routine: AutomationRoutine) {
        self.routine = routine
    }
}

/// What a standing permission rule allows.
public enum AutomationPermissionMode: String, Codable, Sendable, Hashable {
    case alwaysAllow = "always_allow"
    case needsApproval = "needs_approval"
    case blocked
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// A standing permission rule. `GET /api/permissions` -> `{ rules }`; the phone may only read them.
public struct AutomationPermissionRule: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let slug: String
    public let account: String
    public let recipient: String
    public let mode: AutomationPermissionMode
    public let unattended: Bool
    public let createdAt: Int

    public init(id: String, slug: String, account: String, recipient: String, mode: AutomationPermissionMode, unattended: Bool, createdAt: Int) {
        self.id = id
        self.slug = slug
        self.account = account
        self.recipient = recipient
        self.mode = mode
        self.unattended = unattended
        self.createdAt = createdAt
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case slug
        case account
        case recipient
        case mode
        case unattended
        case createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        slug = try c.decode(String.self, forKey: .slug)
        account = try c.decode(String.self, forKey: .account)
        recipient = try c.decode(String.self, forKey: .recipient)
        mode = (try? c.decode(AutomationPermissionMode.self, forKey: .mode)) ?? .unknown
        unattended = try c.decode(Bool.self, forKey: .unattended)
        createdAt = try c.decode(Int.self, forKey: .createdAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(slug, forKey: .slug)
        try c.encode(account, forKey: .account)
        try c.encode(recipient, forKey: .recipient)
        try c.encode(mode, forKey: .mode)
        try c.encode(unattended, forKey: .unattended)
        try c.encode(createdAt, forKey: .createdAt)
    }
}

/// `GET /api/permissions` -> `{ rules }`.
public struct AutomationPermissionsResponse: Codable, Sendable, Hashable, Equatable {
    public let rules: [AutomationPermissionRule]

    public init(rules: [AutomationPermissionRule]) {
        self.rules = rules
    }
}
