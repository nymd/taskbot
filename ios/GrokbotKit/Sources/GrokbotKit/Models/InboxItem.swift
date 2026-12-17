import Foundation

public enum InboxKind: String, Codable, Sendable, Hashable {
    case decision
    case finding
    case problem
    case commitment
    case opportunity
    case followup
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public enum InboxPriority: String, Codable, Sendable, Hashable {
    case urgent
    case normal
    case low
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public enum InboxStatus: String, Codable, Sendable, Hashable {
    case open
    case done
    case dismissed
    case snoozed
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public struct InboxItem: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let botId: String?
    public let kind: InboxKind
    public let priority: InboxPriority
    public let title: String
    public let body: String
    public let recommendation: String
    public let source: String
    public let dedupeKey: String
    public let dueAt: Int?
    public let status: InboxStatus
    public let snoozedUntil: Int?
    public let area: Area?
    public let createdAt: Int
    public let updatedAt: Int

    public init(
        id: String,
        botId: String?,
        kind: InboxKind,
        priority: InboxPriority,
        title: String,
        body: String,
        recommendation: String,
        source: String,
        dedupeKey: String,
        dueAt: Int?,
        status: InboxStatus,
        snoozedUntil: Int?,
        area: Area?,
        createdAt: Int,
        updatedAt: Int
    ) {
        self.id = id
        self.botId = botId
        self.kind = kind
        self.priority = priority
        self.title = title
        self.body = body
        self.recommendation = recommendation
        self.source = source
        self.dedupeKey = dedupeKey
        self.dueAt = dueAt
        self.status = status
        self.snoozedUntil = snoozedUntil
        self.area = area
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case botId
        case kind
        case priority
        case title
        case body
        case recommendation
        case source
        case dedupeKey
        case dueAt
        case status
        case snoozedUntil
        case area
        case createdAt
        case updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        botId = try c.decodeIfPresent(String.self, forKey: .botId)
        kind = (try? c.decode(InboxKind.self, forKey: .kind)) ?? .unknown
        priority = (try? c.decode(InboxPriority.self, forKey: .priority)) ?? .unknown
        title = try c.decode(String.self, forKey: .title)
        body = try c.decode(String.self, forKey: .body)
        recommendation = try c.decode(String.self, forKey: .recommendation)
        source = try c.decode(String.self, forKey: .source)
        dedupeKey = try c.decode(String.self, forKey: .dedupeKey)
        dueAt = try c.decodeIfPresent(Int.self, forKey: .dueAt)
        status = (try? c.decode(InboxStatus.self, forKey: .status)) ?? .unknown
        snoozedUntil = try c.decodeIfPresent(Int.self, forKey: .snoozedUntil)
        area = try c.decodeIfPresent(Area.self, forKey: .area)
        createdAt = try c.decode(Int.self, forKey: .createdAt)
        updatedAt = try c.decode(Int.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encodeIfPresent(botId, forKey: .botId)
        try c.encode(kind, forKey: .kind)
        try c.encode(priority, forKey: .priority)
        try c.encode(title, forKey: .title)
        try c.encode(body, forKey: .body)
        try c.encode(recommendation, forKey: .recommendation)
        try c.encode(source, forKey: .source)
        try c.encode(dedupeKey, forKey: .dedupeKey)
        try c.encodeIfPresent(dueAt, forKey: .dueAt)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(snoozedUntil, forKey: .snoozedUntil)
        try c.encodeIfPresent(area, forKey: .area)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(updatedAt, forKey: .updatedAt)
    }
}

public struct InboxResponse: Codable, Sendable, Hashable, Equatable {
    public let items: [InboxItem]

    public init(items: [InboxItem]) {
        self.items = items
    }
}

/// `PATCH /inbox/:id` body. `snoozedUntil` is milliseconds since the epoch.
public struct InboxUpdate: Codable, Sendable, Hashable, Equatable {
    public let status: InboxStatus
    public let snoozedUntil: Int?

    public init(status: InboxStatus, snoozedUntil: Int? = nil) {
        self.status = status
        self.snoozedUntil = snoozedUntil
    }
}

public struct InboxUpdateResponse: Codable, Sendable, Hashable, Equatable {
    public let item: InboxItem

    public init(item: InboxItem) {
        self.item = item
    }
}

public struct AreaResponse: Codable, Sendable, Hashable, Equatable {
    public let ok: Bool

    public init(ok: Bool) {
        self.ok = ok
    }
}
