import Foundation

public enum RowKind: String, Codable, Sendable, Hashable {
    case message
    case toolCall = "tool-call"
    case card
    case event
    case notice
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public struct MessageCitation: Codable, Sendable, Hashable, Equatable {
    public let url: String
    public let title: String?

    public init(url: String, title: String?) {
        self.url = url
        self.title = title
    }
}

/// Set when a message came from another bot, a routine or a voice call rather than the user typing.
public struct MessageFrom: Codable, Sendable, Hashable, Equatable {
    public enum Source: String, Codable, Sendable, Hashable {
        case bot
        case routine
        case voice
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    public let kind: Source
    public let id: String
    public let name: String

    public init(kind: Source, id: String, name: String) {
        self.kind = kind
        self.id = id
        self.name = name
    }

    private enum CodingKeys: String, CodingKey {
        case kind
        case id
        case name
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = (try? c.decode(Source.self, forKey: .kind)) ?? .unknown
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(kind, forKey: .kind)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
    }
}

public struct MessageBody: Codable, Sendable, Hashable, Equatable {
    public enum Role: String, Codable, Sendable, Hashable {
        case user
        case assistant
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    public let type: String
    public let role: Role
    public let text: String
    /// True while the assistant is still streaming this message.
    public let streaming: Bool?
    public let from: MessageFrom?
    public let citations: [MessageCitation]?
    /// Origin of the turn that wrote this row; `self` marks taskbot's own work.
    public let origin: TurnOrigin?
    /// Files attached to this message, when it carries any.
    public let attachments: [Attachment]?

    public init(type: String = "message", role: Role, text: String, streaming: Bool? = nil, from: MessageFrom? = nil, citations: [MessageCitation]? = nil, origin: TurnOrigin? = nil, attachments: [Attachment]? = nil) {
        self.type = type
        self.role = role
        self.text = text
        self.streaming = streaming
        self.from = from
        self.citations = citations
        self.origin = origin
        self.attachments = attachments
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case role
        case text
        case streaming
        case from
        case citations
        case origin
        case attachments
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        role = (try? c.decode(Role.self, forKey: .role)) ?? .unknown
        text = try c.decode(String.self, forKey: .text)
        streaming = try c.decodeIfPresent(Bool.self, forKey: .streaming)
        from = try c.decodeIfPresent(MessageFrom.self, forKey: .from)
        citations = try c.decodeIfPresent([MessageCitation].self, forKey: .citations)
        origin = try c.decodeIfPresent(TurnOrigin.self, forKey: .origin)
        attachments = try c.decodeIfPresent([Attachment].self, forKey: .attachments)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(role, forKey: .role)
        try c.encode(text, forKey: .text)
        try c.encodeIfPresent(streaming, forKey: .streaming)
        try c.encodeIfPresent(from, forKey: .from)
        try c.encodeIfPresent(citations, forKey: .citations)
        try c.encodeIfPresent(origin, forKey: .origin)
        try c.encodeIfPresent(attachments, forKey: .attachments)
    }
}

public struct ToolCallBody: Codable, Sendable, Hashable, Equatable {
    public enum Status: String, Codable, Sendable, Hashable {
        case running
        case done
        case error
        case awaitingApproval = "awaiting-approval"
        case denied
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    public let type: String
    public let callId: String
    public let name: String
    /// Human phrase, e.g. "Clicking on screen".
    public let label: String
    public let status: Status
    /// Arbitrary JSON: the tool's arguments.
    public let args: JSONValue?
    public let summary: String?
    /// Data URL thumbnail for computer actions.
    public let screenshot: String?
    public let origin: TurnOrigin?

    public init(
        type: String = "tool-call",
        callId: String,
        name: String,
        label: String,
        status: Status,
        args: JSONValue? = nil,
        summary: String? = nil,
        screenshot: String? = nil,
        origin: TurnOrigin? = nil
    ) {
        self.type = type
        self.callId = callId
        self.name = name
        self.label = label
        self.status = status
        self.args = args
        self.summary = summary
        self.screenshot = screenshot
        self.origin = origin
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case callId
        case name
        case label
        case status
        case args
        case summary
        case screenshot
        case origin
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        callId = try c.decode(String.self, forKey: .callId)
        name = try c.decode(String.self, forKey: .name)
        label = try c.decode(String.self, forKey: .label)
        status = (try? c.decode(Status.self, forKey: .status)) ?? .unknown
        args = try c.decodeIfPresent(JSONValue.self, forKey: .args)
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        screenshot = try c.decodeIfPresent(String.self, forKey: .screenshot)
        origin = try c.decodeIfPresent(TurnOrigin.self, forKey: .origin)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(callId, forKey: .callId)
        try c.encode(name, forKey: .name)
        try c.encode(label, forKey: .label)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(args, forKey: .args)
        try c.encodeIfPresent(summary, forKey: .summary)
        try c.encodeIfPresent(screenshot, forKey: .screenshot)
        try c.encodeIfPresent(origin, forKey: .origin)
    }
}

/// The second discriminator inside `type == "card"` rows; unknown values decode to `.unknown`.
public enum CardKind: String, Codable, Sendable, Hashable {
    case approval
    case question
    case connect
    case draft
    case login
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

public struct ApprovalCard: Codable, Sendable, Hashable, Equatable {
    public enum Status: String, Codable, Sendable, Hashable {
        case pending
        case allowed
        case always
        case denied
        case expired
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    public let type: String
    public let card: String
    public let approvalId: String
    public let title: String
    public let detail: String
    public let tool: String
    public let toolkit: String?
    public let toolkitName: String?
    public let logo: String?
    /// Arbitrary JSON: the tool's arguments.
    public let args: JSONValue?
    public let status: Status
    /// True when the detail was cut at the server's limit.
    public let truncated: Bool?
    public let origin: TurnOrigin?

    public init(
        type: String = "card",
        approvalId: String,
        title: String,
        detail: String,
        tool: String,
        toolkit: String? = nil,
        toolkitName: String? = nil,
        logo: String? = nil,
        args: JSONValue? = nil,
        status: Status,
        truncated: Bool? = nil,
        origin: TurnOrigin? = nil
    ) {
        self.type = type
        self.card = "approval"
        self.approvalId = approvalId
        self.title = title
        self.detail = detail
        self.tool = tool
        self.toolkit = toolkit
        self.toolkitName = toolkitName
        self.logo = logo
        self.args = args
        self.status = status
        self.truncated = truncated
        self.origin = origin
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case card
        case approvalId
        case title
        case detail
        case tool
        case toolkit
        case toolkitName
        case logo
        case args
        case status
        case truncated
        case origin
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        card = try c.decode(String.self, forKey: .card)
        approvalId = try c.decode(String.self, forKey: .approvalId)
        title = try c.decode(String.self, forKey: .title)
        detail = try c.decode(String.self, forKey: .detail)
        tool = try c.decode(String.self, forKey: .tool)
        toolkit = try c.decodeIfPresent(String.self, forKey: .toolkit)
        toolkitName = try c.decodeIfPresent(String.self, forKey: .toolkitName)
        logo = try c.decodeIfPresent(String.self, forKey: .logo)
        args = try c.decodeIfPresent(JSONValue.self, forKey: .args)
        status = (try? c.decode(Status.self, forKey: .status)) ?? .unknown
        truncated = try c.decodeIfPresent(Bool.self, forKey: .truncated)
        origin = try c.decodeIfPresent(TurnOrigin.self, forKey: .origin)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(card, forKey: .card)
        try c.encode(approvalId, forKey: .approvalId)
        try c.encode(title, forKey: .title)
        try c.encode(detail, forKey: .detail)
        try c.encode(tool, forKey: .tool)
        try c.encodeIfPresent(toolkit, forKey: .toolkit)
        try c.encodeIfPresent(toolkitName, forKey: .toolkitName)
        try c.encodeIfPresent(logo, forKey: .logo)
        try c.encodeIfPresent(args, forKey: .args)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(truncated, forKey: .truncated)
        try c.encodeIfPresent(origin, forKey: .origin)
    }
}

public struct QuestionCard: Codable, Sendable, Hashable, Equatable {
    public enum Status: String, Codable, Sendable, Hashable {
        case pending
        case answered
        case dismissed
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    public let type: String
    public let card: String
    public let question: String
    public let options: [String]
    public let status: Status
    public let answer: String?
    public let origin: TurnOrigin?

    public init(
        type: String = "card",
        question: String,
        options: [String],
        status: Status,
        answer: String? = nil,
        origin: TurnOrigin? = nil
    ) {
        self.type = type
        self.card = "question"
        self.question = question
        self.options = options
        self.status = status
        self.answer = answer
        self.origin = origin
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case card
        case question
        case options
        case status
        case answer
        case origin
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        card = try c.decode(String.self, forKey: .card)
        question = try c.decode(String.self, forKey: .question)
        // A non-string option is skipped instead of failing the card; options that are
        // missing or not a list still fail here, and the row decoder shows the row as
        // an unsupported card.
        let rawOptions = try c.decode([JSONValue].self, forKey: .options)
        options = rawOptions.compactMap { option in
            if case .string(let text) = option {
                return text
            }
            return nil
        }
        status = (try? c.decode(Status.self, forKey: .status)) ?? .unknown
        answer = try c.decodeIfPresent(String.self, forKey: .answer)
        origin = try c.decodeIfPresent(TurnOrigin.self, forKey: .origin)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(card, forKey: .card)
        try c.encode(question, forKey: .question)
        try c.encode(options, forKey: .options)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(answer, forKey: .answer)
        try c.encodeIfPresent(origin, forKey: .origin)
    }
}

public struct ConnectCard: Codable, Sendable, Hashable, Equatable {
    public enum Status: String, Codable, Sendable, Hashable {
        case pending
        case connected
        case skipped
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    public let type: String
    public let card: String
    public let toolkit: String
    public let toolkitName: String
    public let logo: String?
    public let alias: String?
    public let reason: String
    public let status: Status
    public let origin: TurnOrigin?

    public init(
        type: String = "card",
        toolkit: String,
        toolkitName: String,
        logo: String? = nil,
        alias: String? = nil,
        reason: String,
        status: Status,
        origin: TurnOrigin? = nil
    ) {
        self.type = type
        self.card = "connect"
        self.toolkit = toolkit
        self.toolkitName = toolkitName
        self.logo = logo
        self.alias = alias
        self.reason = reason
        self.status = status
        self.origin = origin
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case card
        case toolkit
        case toolkitName
        case logo
        case alias
        case reason
        case status
        case origin
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        card = try c.decode(String.self, forKey: .card)
        toolkit = try c.decode(String.self, forKey: .toolkit)
        toolkitName = try c.decode(String.self, forKey: .toolkitName)
        logo = try c.decodeIfPresent(String.self, forKey: .logo)
        alias = try c.decodeIfPresent(String.self, forKey: .alias)
        reason = try c.decode(String.self, forKey: .reason)
        status = (try? c.decode(Status.self, forKey: .status)) ?? .unknown
        origin = try c.decodeIfPresent(TurnOrigin.self, forKey: .origin)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(card, forKey: .card)
        try c.encode(toolkit, forKey: .toolkit)
        try c.encode(toolkitName, forKey: .toolkitName)
        try c.encodeIfPresent(logo, forKey: .logo)
        try c.encodeIfPresent(alias, forKey: .alias)
        try c.encode(reason, forKey: .reason)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(origin, forKey: .origin)
    }
}

public struct DraftCard: Codable, Sendable, Hashable, Equatable {
    public enum Channel: String, Codable, Sendable, Hashable {
        case email
        case slack
        case message
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    public enum Status: String, Codable, Sendable, Hashable {
        case pending
        case sent
        case discarded
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    public let type: String
    public let card: String
    public let channel: Channel
    public let to: String
    public let subject: String?
    public let text: String
    public let approvalId: String
    public let status: Status

    public init(
        type: String = "card",
        channel: Channel,
        to: String,
        subject: String? = nil,
        text: String,
        approvalId: String,
        status: Status
    ) {
        self.type = type
        self.card = "draft"
        self.channel = channel
        self.to = to
        self.subject = subject
        self.text = text
        self.approvalId = approvalId
        self.status = status
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case card
        case channel
        case to
        case subject
        case text
        case approvalId
        case status
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        card = try c.decode(String.self, forKey: .card)
        channel = (try? c.decode(Channel.self, forKey: .channel)) ?? .unknown
        to = try c.decode(String.self, forKey: .to)
        subject = try c.decodeIfPresent(String.self, forKey: .subject)
        text = try c.decode(String.self, forKey: .text)
        approvalId = try c.decode(String.self, forKey: .approvalId)
        status = (try? c.decode(Status.self, forKey: .status)) ?? .unknown
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(card, forKey: .card)
        try c.encode(channel, forKey: .channel)
        try c.encode(to, forKey: .to)
        try c.encodeIfPresent(subject, forKey: .subject)
        try c.encode(text, forKey: .text)
        try c.encode(approvalId, forKey: .approvalId)
        try c.encode(status, forKey: .status)
    }
}

public struct LoginCard: Codable, Sendable, Hashable, Equatable {
    public enum Status: String, Codable, Sendable, Hashable {
        case open
        case done
        case cancelled
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    public let type: String
    public let card: String
    public let waitId: String
    public let site: String
    public let reason: String
    public let status: Status

    public init(type: String = "card", waitId: String, site: String, reason: String, status: Status) {
        self.type = type
        self.card = "login"
        self.waitId = waitId
        self.site = site
        self.reason = reason
        self.status = status
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case card
        case waitId
        case site
        case reason
        case status
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        card = try c.decode(String.self, forKey: .card)
        waitId = try c.decode(String.self, forKey: .waitId)
        site = try c.decode(String.self, forKey: .site)
        reason = try c.decode(String.self, forKey: .reason)
        status = (try? c.decode(Status.self, forKey: .status)) ?? .unknown
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(card, forKey: .card)
        try c.encode(waitId, forKey: .waitId)
        try c.encode(site, forKey: .site)
        try c.encode(reason, forKey: .reason)
        try c.encode(status, forKey: .status)
    }
}

/// A transcript row. `seq` orders rows; `updatedSeq` is a per-bot revision counter
/// (rows are rewritten while streaming).
public struct Row: Codable, Sendable, Hashable, Equatable {
    public let botId: String
    public let generation: Int
    public let seq: Int
    public let updatedSeq: Int
    public let kind: RowKind
    public let body: RowBody
    public let createdAt: Int

    public init(botId: String, generation: Int, seq: Int, updatedSeq: Int, kind: RowKind, body: RowBody, createdAt: Int) {
        self.botId = botId
        self.generation = generation
        self.seq = seq
        self.updatedSeq = updatedSeq
        self.kind = kind
        self.body = body
        self.createdAt = createdAt
    }

    private enum CodingKeys: String, CodingKey {
        case botId
        case generation
        case seq
        case updatedSeq
        case kind
        case body
        case createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        botId = try c.decode(String.self, forKey: .botId)
        generation = try c.decode(Int.self, forKey: .generation)
        seq = try c.decode(Int.self, forKey: .seq)
        updatedSeq = try c.decode(Int.self, forKey: .updatedSeq)
        kind = try c.decode(RowKind.self, forKey: .kind)
        // A body the server wrote from model arguments can miss a field or carry a wrong type;
        // that becomes this row's unknown-card case instead of failing the whole list.
        body = (try? c.decode(RowBody.self, forKey: .body)) ?? .unknownCard
        createdAt = try c.decode(Int.self, forKey: .createdAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(botId, forKey: .botId)
        try c.encode(generation, forKey: .generation)
        try c.encode(seq, forKey: .seq)
        try c.encode(updatedSeq, forKey: .updatedSeq)
        try c.encode(kind, forKey: .kind)
        try c.encode(body, forKey: .body)
        try c.encode(createdAt, forKey: .createdAt)
    }
}

public struct RowsResponse: Codable, Sendable, Hashable, Equatable {
    public let generation: Int
    public let rows: [Row]

    public init(generation: Int, rows: [Row]) {
        self.generation = generation
        self.rows = rows
    }
}

public struct MessageResponse: Codable, Sendable, Hashable, Equatable {
    public let row: Row

    public init(row: Row) {
        self.row = row
    }
}
