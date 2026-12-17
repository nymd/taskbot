import Foundation

/// One shared memory: what every Bot should know about the user.
public enum MemoryKind: String, Codable, Sendable, Hashable {
    case person
    case org
    case project
    case preference
    case fact
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// Where a shared memory stands: proposed bots want to add, active the user keeps, outdated ones replaced.
public enum MemoryStatus: String, Codable, Sendable, Hashable {
    case active
    case proposed
    case outdated
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// The fields the add and patch forms may send. Every field is optional so a PATCH omits
/// what it is not changing and never sends null.
public struct SharedMemoryPatch: Codable, Sendable, Hashable, Equatable {
    public var kind: MemoryKind?
    public var subject: String?
    public var text: String?
    public var status: MemoryStatus?

    public init(kind: MemoryKind? = nil, subject: String? = nil, text: String? = nil, status: MemoryStatus? = nil) {
        self.kind = kind
        self.subject = subject
        self.text = text
        self.status = status
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        if let kind {
            try container.encode(kind, forKey: .kind)
        }
        if let subject {
            try container.encode(subject, forKey: .subject)
        }
        if let text {
            try container.encode(text, forKey: .text)
        }
        if let status {
            try container.encode(status, forKey: .status)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case kind, subject, text, status
    }
}

public struct SharedMemory: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let kind: MemoryKind
    public let subject: String
    public let text: String
    public let status: MemoryStatus
    public let replacesId: String?
    public let createdAt: Int
    public let updatedAt: Int
    public let stale: Bool

    public init(
        id: String,
        kind: MemoryKind,
        subject: String,
        text: String,
        status: MemoryStatus,
        replacesId: String? = nil,
        createdAt: Int,
        updatedAt: Int,
        stale: Bool = false
    ) {
        self.id = id
        self.kind = kind
        self.subject = subject
        self.text = text
        self.status = status
        self.replacesId = replacesId
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.stale = stale
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = (try? c.decode(MemoryKind.self, forKey: .kind)) ?? .unknown
        subject = try c.decodeIfPresent(String.self, forKey: .subject) ?? ""
        text = try c.decode(String.self, forKey: .text)
        status = (try? c.decode(MemoryStatus.self, forKey: .status)) ?? .unknown
        replacesId = try c.decodeIfPresent(String.self, forKey: .replacesId)
        createdAt = try c.decode(Int.self, forKey: .createdAt)
        updatedAt = try c.decode(Int.self, forKey: .updatedAt)
        stale = try c.decodeIfPresent(Bool.self, forKey: .stale) ?? false
    }

    private enum CodingKeys: String, CodingKey {
        case id, kind, subject, text, status, replacesId, createdAt, updatedAt, stale
    }
}

/// `GET /api/shared-memory` -> `{ items }`.
public struct MemoryResponse: Codable, Sendable, Hashable, Equatable {
    public let items: [SharedMemory]

    public init(items: [SharedMemory]) {
        self.items = items
    }
}

/// `POST`/`PATCH /api/shared-memory` -> `{ item }`.
public struct MemoryItemResponse: Codable, Sendable, Hashable, Equatable {
    public let item: SharedMemory

    public init(item: SharedMemory) {
        self.item = item
    }
}
