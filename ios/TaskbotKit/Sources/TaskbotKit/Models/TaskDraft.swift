import Foundation

/// The delivery state of an email draft. The server's `"unknown"` means a send that did not
/// answer; anything this build does not recognise becomes `.other`.
public enum DraftStatus: String, Codable, Sendable, Hashable {
    case draft
    case sending
    case sent
    case failed
    case discarded
    case unknownDelivery = "unknown"
    case other

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .other
    }
}

/// An email the bot is drafting, sending or has sent for a task.
public struct TaskDraft: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let taskId: String
    public let account: String?
    public let accountId: String?
    public let from: String?
    public let to: [String]
    public let cc: [String]
    public let bcc: [String]
    public let subject: String
    public let body: String
    public let threadId: String?
    public let rev: Int
    public let attempt: Int
    public let status: DraftStatus
    public let error: String?
    public let updatedAt: Int

    public init(
        id: String,
        taskId: String,
        account: String?,
        accountId: String?,
        from: String?,
        to: [String],
        cc: [String],
        bcc: [String],
        subject: String,
        body: String,
        threadId: String?,
        rev: Int,
        attempt: Int,
        status: DraftStatus,
        error: String?,
        updatedAt: Int
    ) {
        self.id = id
        self.taskId = taskId
        self.account = account
        self.accountId = accountId
        self.from = from
        self.to = to
        self.cc = cc
        self.bcc = bcc
        self.subject = subject
        self.body = body
        self.threadId = threadId
        self.rev = rev
        self.attempt = attempt
        self.status = status
        self.error = error
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case taskId
        case account
        case accountId
        case from
        case to
        case cc
        case bcc
        case subject
        case body
        case threadId
        case rev
        case attempt
        case status
        case error
        case updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        taskId = try c.decode(String.self, forKey: .taskId)
        account = try c.decodeIfPresent(String.self, forKey: .account)
        accountId = try c.decodeIfPresent(String.self, forKey: .accountId)
        from = try c.decodeIfPresent(String.self, forKey: .from)
        to = try c.decode([String].self, forKey: .to)
        cc = try c.decode([String].self, forKey: .cc)
        bcc = try c.decode([String].self, forKey: .bcc)
        subject = try c.decode(String.self, forKey: .subject)
        body = try c.decode(String.self, forKey: .body)
        threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
        rev = try c.decode(Int.self, forKey: .rev)
        attempt = try c.decode(Int.self, forKey: .attempt)
        status = (try? c.decode(DraftStatus.self, forKey: .status)) ?? .other
        error = try c.decodeIfPresent(String.self, forKey: .error)
        updatedAt = try c.decode(Int.self, forKey: .updatedAt)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(taskId, forKey: .taskId)
        try c.encodeIfPresent(account, forKey: .account)
        try c.encodeIfPresent(accountId, forKey: .accountId)
        try c.encodeIfPresent(from, forKey: .from)
        try c.encode(to, forKey: .to)
        try c.encode(cc, forKey: .cc)
        try c.encode(bcc, forKey: .bcc)
        try c.encode(subject, forKey: .subject)
        try c.encode(body, forKey: .body)
        try c.encodeIfPresent(threadId, forKey: .threadId)
        try c.encode(rev, forKey: .rev)
        try c.encode(attempt, forKey: .attempt)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(error, forKey: .error)
        try c.encode(updatedAt, forKey: .updatedAt)
    }
}

public struct DraftsResponse: Codable, Sendable, Hashable, Equatable {
    public let drafts: [TaskDraft]

    public init(drafts: [TaskDraft]) {
        self.drafts = drafts
    }
}

public struct TaskDraftResponse: Codable, Sendable, Hashable, Equatable {
    public let draft: TaskDraft

    public init(draft: TaskDraft) {
        self.draft = draft
    }
}