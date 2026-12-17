import Foundation

/// The origin of the turn that did the work; `self` marks taskbot's own background work.
public enum TurnOrigin: String, Codable, Sendable, Hashable {
    case user
    case routine
    /// `self` is a reserved word in Swift, so the case keeps a different name and the raw value.
    case selfOrigin = "self"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// A pending or resolved approval, the response of `GET /api/approvals/:id`.
public struct Approval: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let botId: String
    /// 'pending' | 'allowed' | 'always' | 'denied' | 'expired' | anything a newer server adds.
    public let status: String
    public let origin: TurnOrigin
    public let title: String
    public let tool: String
    /// The full detail recomputed from the stored args server-side.
    public let detail: String
    /// True when this is self-origin work and the user has paused taskbot.
    public let paused: Bool

    public init(id: String, botId: String, status: String, origin: TurnOrigin, title: String, tool: String, detail: String, paused: Bool) {
        self.id = id
        self.botId = botId
        self.status = status
        self.origin = origin
        self.title = title
        self.tool = tool
        self.detail = detail
        self.paused = paused
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case botId
        case status
        case origin
        case title
        case tool
        case detail
        case paused
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        botId = try c.decode(String.self, forKey: .botId)
        status = try c.decode(String.self, forKey: .status)
        origin = (try? c.decode(TurnOrigin.self, forKey: .origin)) ?? .unknown
        title = try c.decode(String.self, forKey: .title)
        tool = try c.decode(String.self, forKey: .tool)
        detail = try c.decode(String.self, forKey: .detail)
        paused = try c.decode(Bool.self, forKey: .paused)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(botId, forKey: .botId)
        try c.encode(status, forKey: .status)
        try c.encode(origin, forKey: .origin)
        try c.encode(title, forKey: .title)
        try c.encode(tool, forKey: .tool)
        try c.encode(detail, forKey: .detail)
        try c.encode(paused, forKey: .paused)
    }
}

public struct ApprovalResponse: Codable, Sendable, Hashable, Equatable {
    public let approval: Approval

    public init(approval: Approval) {
        self.approval = approval
    }
}

public enum ApprovalDecision: String, Codable, Sendable, Hashable {
    case allow
    case always
    case deny
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public struct ApprovalDecisionRequest: Codable, Sendable, Hashable, Equatable {
    public let decision: ApprovalDecision

    public init(decision: ApprovalDecision) {
        self.decision = decision
    }
}
