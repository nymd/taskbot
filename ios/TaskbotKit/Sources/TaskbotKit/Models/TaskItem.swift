import Foundation

/// A tracked unit of work. Named `TaskItem` so it never shadows Swift concurrency's `Task`.
public enum TaskState: String, Codable, Sendable, Hashable {
    case ready
    case working
    case needsInput = "needs_input"
    case todo
    case done
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// Where a task came from. Older servers and future sources fall back to `.unknown`.
public enum TaskSource: String, Codable, Sendable, Hashable {
    case gmail
    case gdrive
    case meeting
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public struct TaskItem: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let botId: String
    public let title: String
    public let state: TaskState
    public let note: String
    /// null = the user never set an area.
    public let area: Area?
    public let updatedAt: Int
    /// Older servers omit these; they default to empty or `updatedAt`.
    public let summary: String
    public let description: String
    public let dueAt: Int?
    public let source: TaskSource?
    public let important: Bool
    public let threadBotId: String?
    public let createdAt: Int

    public init(
        id: String,
        botId: String,
        title: String,
        state: TaskState,
        note: String,
        area: Area?,
        updatedAt: Int,
        summary: String = "",
        description: String = "",
        dueAt: Int? = nil,
        source: TaskSource? = nil,
        important: Bool = false,
        threadBotId: String? = nil,
        createdAt: Int? = nil
    ) {
        self.id = id
        self.botId = botId
        self.title = title
        self.state = state
        self.note = note
        self.area = area
        self.updatedAt = updatedAt
        self.summary = summary
        self.description = description
        self.dueAt = dueAt
        self.source = source
        self.important = important
        self.threadBotId = threadBotId
        self.createdAt = createdAt ?? updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case botId
        case title
        case state
        case note
        case area
        case updatedAt
        case summary
        case description
        case dueAt
        case source
        case important
        case threadBotId
        case createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        botId = try c.decode(String.self, forKey: .botId)
        title = try c.decode(String.self, forKey: .title)
        state = (try? c.decode(TaskState.self, forKey: .state)) ?? .unknown
        note = try c.decode(String.self, forKey: .note)
        area = try c.decodeIfPresent(Area.self, forKey: .area)
        updatedAt = try c.decode(Int.self, forKey: .updatedAt)
        summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        dueAt = try c.decodeIfPresent(Int.self, forKey: .dueAt)
        source = try c.decodeIfPresent(TaskSource.self, forKey: .source)
        important = try c.decodeIfPresent(Bool.self, forKey: .important) ?? false
        threadBotId = try c.decodeIfPresent(String.self, forKey: .threadBotId)
        createdAt = try c.decodeIfPresent(Int.self, forKey: .createdAt) ?? updatedAt
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(botId, forKey: .botId)
        try c.encode(title, forKey: .title)
        try c.encode(state, forKey: .state)
        try c.encode(note, forKey: .note)
        try c.encodeIfPresent(area, forKey: .area)
        try c.encode(updatedAt, forKey: .updatedAt)
        try c.encode(summary, forKey: .summary)
        try c.encode(description, forKey: .description)
        try c.encodeIfPresent(dueAt, forKey: .dueAt)
        try c.encodeIfPresent(source, forKey: .source)
        try c.encode(important, forKey: .important)
        try c.encodeIfPresent(threadBotId, forKey: .threadBotId)
        try c.encode(createdAt, forKey: .createdAt)
    }
}

public struct TasksResponse: Codable, Sendable, Hashable, Equatable {
    public let tasks: [TaskItem]

    public init(tasks: [TaskItem]) {
        self.tasks = tasks
    }
}

public struct TaskEnvelope: Codable, Sendable, Hashable, Equatable {
    public let task: TaskItem

    public init(task: TaskItem) {
        self.task = task
    }
}
