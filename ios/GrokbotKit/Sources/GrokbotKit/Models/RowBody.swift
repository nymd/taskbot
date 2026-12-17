import Foundation

/// The row body union. A new server `type` decodes to `.unknown` instead of failing the whole row,
/// and a card whose `card` discriminator is new decodes to `.unknownCard`.
public enum RowBody: Codable, Sendable, Hashable, Equatable {
    case message(MessageBody)
    case toolCall(ToolCallBody)
    case approvalCard(ApprovalCard)
    case questionCard(QuestionCard)
    case connectCard(ConnectCard)
    case draftCard(DraftCard)
    case loginCard(LoginCard)
    case unknownCard
    case event(EventBody)
    case notice(NoticeBody)
    case unknown(type: String)

    private enum CodingKeys: String, CodingKey {
        case type
        case card
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "message":
            self = .message(try MessageBody(from: decoder))
        case "tool-call":
            self = .toolCall(try ToolCallBody(from: decoder))
        case "card":
            let card = try container.decodeIfPresent(String.self, forKey: .card) ?? ""
            switch card {
            case "approval":
                self = .approvalCard(try ApprovalCard(from: decoder))
            case "question":
                self = .questionCard(try QuestionCard(from: decoder))
            case "connect":
                self = .connectCard(try ConnectCard(from: decoder))
            case "draft":
                self = .draftCard(try DraftCard(from: decoder))
            case "login":
                self = .loginCard(try LoginCard(from: decoder))
            default:
                self = .unknownCard
            }
        case "event":
            self = .event(try EventBody(from: decoder))
        case "notice":
            self = .notice(try NoticeBody(from: decoder))
        default:
            self = .unknown(type: type)
        }
    }

    public func encode(to encoder: any Encoder) throws {
        switch self {
        case .message(let body):
            try body.encode(to: encoder)
        case .toolCall(let body):
            try body.encode(to: encoder)
        case .approvalCard(let body):
            try body.encode(to: encoder)
        case .questionCard(let body):
            try body.encode(to: encoder)
        case .connectCard(let body):
            try body.encode(to: encoder)
        case .draftCard(let body):
            try body.encode(to: encoder)
        case .loginCard(let body):
            try body.encode(to: encoder)
        case .unknownCard:
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode("card", forKey: .type)
            try c.encode("unknown", forKey: .card)
        case .event(let body):
            try body.encode(to: encoder)
        case .notice(let body):
            try body.encode(to: encoder)
        case .unknown(let type):
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(type, forKey: .type)
        }
    }
}

public struct EventBody: Codable, Sendable, Hashable, Equatable {
    public let type: String
    /// 'routine-created' | 'routine-updated' | 'routine-run' | 'task-changed' | 'bot-message' |
    /// 'conversation-cleared' | 'computer' | 'voice-call' | 'meeting' | anything a newer server adds.
    public let event: String
    public let text: String
    public let ref: String?
    /// voice-call only: the call record, set on the end-of-call row.
    public let call: VoiceCallRecord?

    public init(type: String = "event", event: String, text: String, ref: String? = nil, call: VoiceCallRecord? = nil) {
        self.type = type
        self.event = event
        self.text = text
        self.ref = ref
        self.call = call
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case event
        case text
        case ref
        case call
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        event = try c.decode(String.self, forKey: .event)
        text = try c.decode(String.self, forKey: .text)
        ref = try c.decodeIfPresent(String.self, forKey: .ref)
        call = try c.decodeIfPresent(VoiceCallRecord.self, forKey: .call)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(event, forKey: .event)
        try c.encode(text, forKey: .text)
        try c.encodeIfPresent(ref, forKey: .ref)
        try c.encodeIfPresent(call, forKey: .call)
    }
}

public struct VoiceCallRecord: Codable, Sendable, Hashable, Equatable {
    public struct TranscriptLine: Codable, Sendable, Hashable, Equatable {
        public enum Role: String, Codable, Sendable, Hashable {
            case user
            case assistant
            case unknown

            public init(from decoder: Decoder) throws {
                let raw = try decoder.singleValueContainer().decode(String.self)
                self = Self(rawValue: raw) ?? .unknown
            }
        }

        public let role: Role
        public let text: String

        public init(role: Role, text: String) {
            self.role = role
            self.text = text
        }

        private enum CodingKeys: String, CodingKey {
            case role
            case text
        }

        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            role = (try? c.decode(Role.self, forKey: .role)) ?? .unknown
            text = try c.decode(String.self, forKey: .text)
        }

        public func encode(to encoder: any Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(role, forKey: .role)
            try c.encode(text, forKey: .text)
        }
    }

    public enum Phase: String, Codable, Sendable, Hashable {
        case started
        case ended
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    public let id: String
    public let phase: Phase
    public let durationMs: Int?
    public let summary: String?
    public let transcript: [TranscriptLine]?
    public let tasks: [String]?

    public init(id: String, phase: Phase, durationMs: Int? = nil, summary: String? = nil, transcript: [TranscriptLine]? = nil, tasks: [String]? = nil) {
        self.id = id
        self.phase = phase
        self.durationMs = durationMs
        self.summary = summary
        self.transcript = transcript
        self.tasks = tasks
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case phase
        case durationMs
        case summary
        case transcript
        case tasks
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        phase = (try? c.decode(Phase.self, forKey: .phase)) ?? .unknown
        durationMs = try c.decodeIfPresent(Int.self, forKey: .durationMs)
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        transcript = try c.decodeIfPresent([TranscriptLine].self, forKey: .transcript)
        tasks = try c.decodeIfPresent([String].self, forKey: .tasks)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(phase, forKey: .phase)
        try c.encodeIfPresent(durationMs, forKey: .durationMs)
        try c.encodeIfPresent(summary, forKey: .summary)
        try c.encodeIfPresent(transcript, forKey: .transcript)
        try c.encodeIfPresent(tasks, forKey: .tasks)
    }
}

public struct NoticeBody: Codable, Sendable, Hashable, Equatable {
    public enum Tone: String, Codable, Sendable, Hashable {
        case info
        case warn
        case error
        case unknown

        public init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Self(rawValue: raw) ?? .unknown
        }
    }

    public let type: String
    public let text: String
    public let tone: Tone?

    public init(type: String = "notice", text: String, tone: Tone? = nil) {
        self.type = type
        self.text = text
        self.tone = tone
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case text
        case tone
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        text = try c.decode(String.self, forKey: .text)
        tone = try c.decodeIfPresent(Tone.self, forKey: .tone)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(text, forKey: .text)
        try c.encodeIfPresent(tone, forKey: .tone)
    }
}
