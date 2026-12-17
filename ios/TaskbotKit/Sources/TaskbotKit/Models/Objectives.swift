import Foundation

/// An objective's status. Unknown values decode to `.unknown` and are never sent back.
public enum ObjectiveStatus: String, Codable, Sendable, Hashable {
    case active
    case waiting
    case blocked
    case verifying
    case paused
    case done
    case canceled
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// One planned step of an objective.
public struct ObjectiveStep: Codable, Sendable, Hashable, Equatable {
    public let text: String
    public let done: Bool

    public init(text: String, done: Bool) {
        self.text = text
        self.done = done
    }
}

/// A persistent multi-day objective owned by a bot.
public struct Objective: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let botId: String
    public let title: String
    public let detail: String
    public let status: ObjectiveStatus
    public let steps: [ObjectiveStep]
    public let blocker: String
    public let evidence: String
    public let dependsOn: [String]
    public let cadenceMin: Int?
    public let nextCheckAt: Int?
    public let createdAt: Int
    public let updatedAt: Int

    public init(
        id: String,
        botId: String,
        title: String,
        detail: String,
        status: ObjectiveStatus,
        steps: [ObjectiveStep],
        blocker: String,
        evidence: String,
        dependsOn: [String],
        cadenceMin: Int?,
        nextCheckAt: Int?,
        createdAt: Int,
        updatedAt: Int
    ) {
        self.id = id
        self.botId = botId
        self.title = title
        self.detail = detail
        self.status = status
        self.steps = steps
        self.blocker = blocker
        self.evidence = evidence
        self.dependsOn = dependsOn
        self.cadenceMin = cadenceMin
        self.nextCheckAt = nextCheckAt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case botId
        case title
        case detail
        case status
        case steps
        case blocker
        case evidence
        case dependsOn
        case cadenceMin
        case nextCheckAt
        case createdAt
        case updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        botId = try c.decode(String.self, forKey: .botId)
        title = try c.decode(String.self, forKey: .title)
        detail = try c.decodeIfPresent(String.self, forKey: .detail) ?? ""
        status = (try? c.decode(ObjectiveStatus.self, forKey: .status)) ?? .unknown
        steps = (try? c.decode([ObjectiveStep].self, forKey: .steps)) ?? []
        blocker = try c.decodeIfPresent(String.self, forKey: .blocker) ?? ""
        evidence = try c.decodeIfPresent(String.self, forKey: .evidence) ?? ""
        dependsOn = (try? c.decode([String].self, forKey: .dependsOn)) ?? []
        cadenceMin = try c.decodeIfPresent(Int.self, forKey: .cadenceMin)
        nextCheckAt = try c.decodeIfPresent(Int.self, forKey: .nextCheckAt)
        createdAt = try c.decode(Int.self, forKey: .createdAt)
        updatedAt = try c.decode(Int.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(botId, forKey: .botId)
        try c.encode(title, forKey: .title)
        try c.encode(detail, forKey: .detail)
        try c.encode(status, forKey: .status)
        try c.encode(steps, forKey: .steps)
        try c.encode(blocker, forKey: .blocker)
        try c.encode(evidence, forKey: .evidence)
        try c.encode(dependsOn, forKey: .dependsOn)
        if let cadenceMin {
            try c.encode(cadenceMin, forKey: .cadenceMin)
        } else {
            try c.encodeNil(forKey: .cadenceMin)
        }
        if let nextCheckAt {
            try c.encode(nextCheckAt, forKey: .nextCheckAt)
        } else {
            try c.encodeNil(forKey: .nextCheckAt)
        }
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(updatedAt, forKey: .updatedAt)
    }
}

/// Who owes whom on a commitment. `by_user` = the user owes the counterparty.
public enum CommitmentDirection: String, Codable, Sendable, Hashable {
    case byUser = "by_user"
    case toUser = "to_user"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// A commitment's status. `proposed` items wait for the user to track or discard them.
public enum CommitmentStatus: String, Codable, Sendable, Hashable {
    case proposed
    case open
    case done
    case dropped
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// A tracked commitment the user owes someone or is owed.
public struct Commitment: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let direction: CommitmentDirection
    public let counterparty: String
    public let summary: String
    public let dueAt: Int?
    public let status: CommitmentStatus
    public let createdAt: Int
    public let updatedAt: Int

    public init(
        id: String,
        direction: CommitmentDirection,
        counterparty: String,
        summary: String,
        dueAt: Int?,
        status: CommitmentStatus,
        createdAt: Int,
        updatedAt: Int
    ) {
        self.id = id
        self.direction = direction
        self.counterparty = counterparty
        self.summary = summary
        self.dueAt = dueAt
        self.status = status
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case direction
        case counterparty
        case summary
        case dueAt
        case status
        case createdAt
        case updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        direction = (try? c.decode(CommitmentDirection.self, forKey: .direction)) ?? .unknown
        counterparty = try c.decodeIfPresent(String.self, forKey: .counterparty) ?? ""
        summary = try c.decode(String.self, forKey: .summary)
        dueAt = try c.decodeIfPresent(Int.self, forKey: .dueAt)
        status = (try? c.decode(CommitmentStatus.self, forKey: .status)) ?? .unknown
        createdAt = try c.decode(Int.self, forKey: .createdAt)
        updatedAt = try c.decode(Int.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(direction, forKey: .direction)
        try c.encode(counterparty, forKey: .counterparty)
        try c.encode(summary, forKey: .summary)
        if let dueAt {
            try c.encode(dueAt, forKey: .dueAt)
        } else {
            try c.encodeNil(forKey: .dueAt)
        }
        try c.encode(status, forKey: .status)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(updatedAt, forKey: .updatedAt)
    }
}

/// The coding agent a delegation runs with.
public enum DelegationExecutor: String, Codable, Sendable, Hashable {
    case subagent
    case claudeCode = "claude-code"
    case codex
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// A delegated run's status. `waiting` and `running` are in progress; `review` awaits the user.
public enum DelegationStatus: String, Codable, Sendable, Hashable {
    case waiting
    case running
    case review
    case accepted
    case rejected
    case failed
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// A delegated coding task the user's computer runs for them.
public struct Delegation: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let executor: DelegationExecutor
    public let project: String
    public let brief: String
    public let dependsOn: [String]
    public let status: DelegationStatus
    public let result: String
    public let startedAt: Int?
    public let createdAt: Int
    public let updatedAt: Int

    public init(
        id: String,
        executor: DelegationExecutor,
        project: String,
        brief: String,
        dependsOn: [String],
        status: DelegationStatus,
        result: String,
        startedAt: Int?,
        createdAt: Int,
        updatedAt: Int
    ) {
        self.id = id
        self.executor = executor
        self.project = project
        self.brief = brief
        self.dependsOn = dependsOn
        self.status = status
        self.result = result
        self.startedAt = startedAt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case executor
        case project
        case brief
        case dependsOn
        case status
        case result
        case startedAt
        case createdAt
        case updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        executor = (try? c.decode(DelegationExecutor.self, forKey: .executor)) ?? .unknown
        project = try c.decodeIfPresent(String.self, forKey: .project) ?? ""
        brief = try c.decodeIfPresent(String.self, forKey: .brief) ?? ""
        dependsOn = (try? c.decode([String].self, forKey: .dependsOn)) ?? []
        status = (try? c.decode(DelegationStatus.self, forKey: .status)) ?? .unknown
        result = try c.decodeIfPresent(String.self, forKey: .result) ?? ""
        startedAt = try c.decodeIfPresent(Int.self, forKey: .startedAt)
        createdAt = try c.decode(Int.self, forKey: .createdAt)
        updatedAt = try c.decode(Int.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(executor, forKey: .executor)
        try c.encode(project, forKey: .project)
        try c.encode(brief, forKey: .brief)
        try c.encode(dependsOn, forKey: .dependsOn)
        try c.encode(status, forKey: .status)
        try c.encode(result, forKey: .result)
        if let startedAt {
            try c.encode(startedAt, forKey: .startedAt)
        } else {
            try c.encodeNil(forKey: .startedAt)
        }
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(updatedAt, forKey: .updatedAt)
    }
}

public struct ObjectivesResponse: Codable, Sendable, Hashable, Equatable {
    public let objectives: [Objective]

    public init(objectives: [Objective]) {
        self.objectives = objectives
    }
}

public struct ObjectiveEnvelope: Codable, Sendable, Hashable, Equatable {
    public let objective: Objective

    public init(objective: Objective) {
        self.objective = objective
    }
}

public struct CommitmentsResponse: Codable, Sendable, Hashable, Equatable {
    public let items: [Commitment]

    public init(items: [Commitment]) {
        self.items = items
    }
}

public struct CommitmentEnvelope: Codable, Sendable, Hashable, Equatable {
    public let item: Commitment

    public init(item: Commitment) {
        self.item = item
    }
}

public struct DelegationsResponse: Codable, Sendable, Hashable, Equatable {
    public let items: [Delegation]

    public init(items: [Delegation]) {
        self.items = items
    }
}

public struct DelegationEnvelope: Codable, Sendable, Hashable, Equatable {
    public let item: Delegation

    public init(item: Delegation) {
        self.item = item
    }
}