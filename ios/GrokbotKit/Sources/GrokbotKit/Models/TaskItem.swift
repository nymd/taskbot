import Foundation

/// A tracked unit of work. Named `TaskItem` so it never shadows Swift concurrency's `Task`.
public enum TaskState: String, Codable, Sendable, Hashable {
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

public struct TaskItem: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let botId: String
    public let title: String
    public let state: TaskState
    public let note: String
    /// null = the user never set an area.
    public let area: Area?
    public let updatedAt: Int

    public init(id: String, botId: String, title: String, state: TaskState, note: String, area: Area?, updatedAt: Int) {
        self.id = id
        self.botId = botId
        self.title = title
        self.state = state
        self.note = note
        self.area = area
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case botId
        case title
        case state
        case note
        case area
        case updatedAt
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
    }
}

public struct TasksResponse: Codable, Sendable, Hashable, Equatable {
    public let tasks: [TaskItem]

    public init(tasks: [TaskItem]) {
        self.tasks = tasks
    }
}
