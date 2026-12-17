import Foundation

/// How far the processing of a recorded meeting has got. A future server's new step decodes to `.unknown`.
public enum MeetingStatus: String, Codable, Sendable, Hashable {
    case queued
    case transcribing
    case naming
    case extracting
    case saving
    case publishing
    case done
    case failed
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// Who started the recording: the meetrec watcher (`auto`) or the user (`manual`).
public enum MeetingTrigger: String, Codable, Sendable, Hashable {
    case auto
    case manual
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// Which side of the call a transcript segment came from. `mic` is the user's own microphone.
public enum MeetingStream: String, Codable, Sendable, Hashable {
    case mic
    case remote
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// How a speaker got their name: a voiceprint match, a guess from the conversation, or the user.
public enum MeetingSpeakerSource: String, Codable, Sendable, Hashable {
    case voiceprint
    case llm
    case user
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// An attendee's answer to a calendar invitation.
public enum MeetingResponse: String, Codable, Sendable, Hashable {
    case accepted
    case declined
    case tentative
    case needsAction
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// An attendee's calendar response. The server either leaves the key out (the calendar never
/// reported an answer) or sends `null` (it reported none), and the two are shown differently.
public enum MeetingAttendeeResponse: Codable, Sendable, Hashable, Equatable {
    /// The `response` key was absent from the payload.
    case absent
    /// The `response` key was present and `null`.
    case none
    /// A response value, including `.unknown` for a value this build does not know.
    case value(MeetingResponse)

    public init(from decoder: any Decoder) throws {
        let response = try? MeetingResponse(from: decoder)
        self = response.map { Self.value($0) } ?? .none
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .absent:
            try container.encodeNil()
        case .none:
            try container.encodeNil()
        case .value(let response):
            try container.encode(response)
        }
    }
}

/// One line of the transcript.
public struct MeetingSegment: Codable, Sendable, Hashable, Equatable {
    public let stream: MeetingStream
    /// A speaker label such as "S2" when the speaker is unknown, otherwise a name.
    public let speaker: String
    /// Fractional seconds from the start of the recording, not milliseconds.
    public let start: Double
    public let end: Double
    public let text: String

    public init(stream: MeetingStream, speaker: String, start: Double, end: Double, text: String) {
        self.stream = stream
        self.speaker = speaker
        self.start = start
        self.end = end
        self.text = text
    }

    private enum CodingKeys: String, CodingKey {
        case stream
        case speaker
        case start
        case end
        case text
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        stream = (try? c.decode(MeetingStream.self, forKey: .stream)) ?? .unknown
        speaker = try c.decodeIfPresent(String.self, forKey: .speaker) ?? ""
        start = try c.decodeIfPresent(Double.self, forKey: .start) ?? 0
        end = try c.decodeIfPresent(Double.self, forKey: .end) ?? 0
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(stream, forKey: .stream)
        try c.encode(speaker, forKey: .speaker)
        try c.encode(start, forKey: .start)
        try c.encode(end, forKey: .end)
        try c.encode(text, forKey: .text)
    }
}

/// A voice the pipeline found in the recording, with the talk time attributed to it.
public struct MeetingSpeaker: Codable, Sendable, Hashable, Equatable {
    public let label: String
    /// null until the pipeline or the user names the voice.
    public let name: String?
    public let source: MeetingSpeakerSource?
    /// Fractional seconds this speaker talked, not milliseconds.
    public let seconds: Double

    public init(label: String, name: String?, source: MeetingSpeakerSource?, seconds: Double) {
        self.label = label
        self.name = name
        self.source = source
        self.seconds = seconds
    }

    private enum CodingKeys: String, CodingKey {
        case label
        case name
        case source
        case seconds
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        label = try c.decode(String.self, forKey: .label)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        source = try c.decodeIfPresent(MeetingSpeakerSource.self, forKey: .source)
        seconds = try c.decodeIfPresent(Double.self, forKey: .seconds) ?? 0
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(label, forKey: .label)
        try c.encodeIfPresent(name, forKey: .name)
        try c.encodeIfPresent(source, forKey: .source)
        try c.encode(seconds, forKey: .seconds)
    }
}

/// One person on the matched calendar event.
public struct MeetingAttendee: Codable, Sendable, Hashable, Equatable {
    public let name: String?
    public let email: String
    /// This attendee is the user.
    public let isSelf: Bool
    public let response: MeetingAttendeeResponse
    /// The server only sends the key when it is true.
    public let organizer: Bool

    public init(name: String?, email: String, isSelf: Bool, response: MeetingAttendeeResponse, organizer: Bool = false) {
        self.name = name
        self.email = email
        self.isSelf = isSelf
        self.response = response
        self.organizer = organizer
    }

    private enum CodingKeys: String, CodingKey {
        case name
        case email
        case selfAttendee = "self"
        case response
        case organizer
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        email = try c.decode(String.self, forKey: .email)
        isSelf = try c.decodeIfPresent(Bool.self, forKey: .selfAttendee) ?? false
        if c.contains(.response) {
            response = (try? c.decode(MeetingAttendeeResponse.self, forKey: .response)) ?? .none
        } else {
            response = .absent
        }
        organizer = try c.decodeIfPresent(Bool.self, forKey: .organizer) ?? false
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(name, forKey: .name)
        try c.encode(email, forKey: .email)
        try c.encode(isSelf, forKey: .selfAttendee)
        if response != .absent {
            try c.encode(response, forKey: .response)
        }
        try c.encode(organizer, forKey: .organizer)
    }
}

/// One thing somebody committed to in the meeting.
public struct MeetingActionItem: Codable, Sendable, Hashable, Equatable {
    public let owner: String
    public let task: String
    /// The deadline as it was spoken, e.g. "Friday"; null when none was said.
    public let due: String?
    /// true when the item is the user's own.
    public let mine: Bool
    public let evidence: String

    public init(owner: String, task: String, due: String?, mine: Bool, evidence: String) {
        self.owner = owner
        self.task = task
        self.due = due
        self.mine = mine
        self.evidence = evidence
    }

    private enum CodingKeys: String, CodingKey {
        case owner
        case task
        case due
        case mine
        case evidence
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        owner = try c.decodeIfPresent(String.self, forKey: .owner) ?? ""
        task = try c.decodeIfPresent(String.self, forKey: .task) ?? ""
        due = try c.decodeIfPresent(String.self, forKey: .due)
        mine = try c.decodeIfPresent(Bool.self, forKey: .mine) ?? false
        evidence = try c.decodeIfPresent(String.self, forKey: .evidence) ?? ""
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(owner, forKey: .owner)
        try c.encode(task, forKey: .task)
        try c.encodeIfPresent(due, forKey: .due)
        try c.encode(mine, forKey: .mine)
        try c.encode(evidence, forKey: .evidence)
    }
}

/// A tool or site named in the meeting.
public struct MeetingMention: Codable, Sendable, Hashable, Equatable {
    public let name: String
    /// Only present when the address was spoken or spelled out.
    public let url: String?
    public let said: String
    public let query: String

    public init(name: String, url: String?, said: String, query: String) {
        self.name = name
        self.url = url
        self.said = said
        self.query = query
    }

    private enum CodingKeys: String, CodingKey {
        case name
        case url
        case said
        case query
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        url = try c.decodeIfPresent(String.self, forKey: .url)
        said = try c.decodeIfPresent(String.self, forKey: .said) ?? ""
        query = try c.decodeIfPresent(String.self, forKey: .query) ?? ""
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(name, forKey: .name)
        try c.encodeIfPresent(url, forKey: .url)
        try c.encode(said, forKey: .said)
        try c.encode(query, forKey: .query)
    }
}

/// The notes the pipeline writes for a meeting. Null until the "extracting" step finishes.
public struct MeetingNotes: Codable, Sendable, Hashable, Equatable {
    public let title: String
    /// A 3-8 word summary of what the meeting covered; empty or absent until notes exist.
    public let headline: String?
    public let summary: String
    public let decisions: [String]
    public let facts: [String]
    public let actionItems: [MeetingActionItem]
    public let mentions: [MeetingMention]?

    public init(
        title: String,
        headline: String?,
        summary: String,
        decisions: [String],
        facts: [String],
        actionItems: [MeetingActionItem],
        mentions: [MeetingMention]?
    ) {
        self.title = title
        self.headline = headline
        self.summary = summary
        self.decisions = decisions
        self.facts = facts
        self.actionItems = actionItems
        self.mentions = mentions
    }

    private enum CodingKeys: String, CodingKey {
        case title
        case headline
        case summary
        case decisions
        case facts
        case actionItems
        case mentions
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        headline = try c.decodeIfPresent(String.self, forKey: .headline)
        summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        decisions = try c.decodeIfPresent([String].self, forKey: .decisions) ?? []
        facts = try c.decodeIfPresent([String].self, forKey: .facts) ?? []
        actionItems = try c.decodeIfPresent([MeetingActionItem].self, forKey: .actionItems) ?? []
        mentions = try c.decodeIfPresent([MeetingMention].self, forKey: .mentions)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(title, forKey: .title)
        try c.encodeIfPresent(headline, forKey: .headline)
        try c.encode(summary, forKey: .summary)
        try c.encode(decisions, forKey: .decisions)
        try c.encode(facts, forKey: .facts)
        try c.encode(actionItems, forKey: .actionItems)
        try c.encodeIfPresent(mentions, forKey: .mentions)
    }
}

/// One row of the meeting list: everything the row shows, without the transcript.
public struct MeetingSummary: Codable, Sendable, Hashable, Equatable {
    public let id: String
    /// The calendar title; empty until the pipeline names the meeting.
    public let title: String
    /// The meeting app, e.g. "Zoom".
    public let app: String
    public let trigger: MeetingTrigger
    /// Epoch milliseconds.
    public let startedAt: Int
    public let endedAt: Int
    public let status: MeetingStatus
    /// Only set while the status is `failed`.
    public let error: String?
    /// The Google Doc in Drive, when the pipeline published one.
    public let docUrl: String?
    /// How many action items belong to the user.
    public let todoCount: Int
    /// Set while the meeting is still processing: why it is waiting, overriding the status chip.
    public let waiting: String?

    public init(
        id: String,
        title: String,
        app: String,
        trigger: MeetingTrigger,
        startedAt: Int,
        endedAt: Int,
        status: MeetingStatus,
        error: String?,
        docUrl: String?,
        todoCount: Int,
        waiting: String?
    ) {
        self.id = id
        self.title = title
        self.app = app
        self.trigger = trigger
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.status = status
        self.error = error
        self.docUrl = docUrl
        self.todoCount = todoCount
        self.waiting = waiting
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case title
        case app
        case trigger
        case startedAt
        case endedAt
        case status
        case error
        case docUrl
        case todoCount
        case waiting
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        app = try c.decodeIfPresent(String.self, forKey: .app) ?? ""
        trigger = (try? c.decode(MeetingTrigger.self, forKey: .trigger)) ?? .unknown
        startedAt = try c.decodeIfPresent(Int.self, forKey: .startedAt) ?? 0
        endedAt = try c.decodeIfPresent(Int.self, forKey: .endedAt) ?? 0
        status = (try? c.decode(MeetingStatus.self, forKey: .status)) ?? .unknown
        error = try c.decodeIfPresent(String.self, forKey: .error)
        docUrl = try c.decodeIfPresent(String.self, forKey: .docUrl)
        todoCount = try c.decodeIfPresent(Int.self, forKey: .todoCount) ?? 0
        waiting = try c.decodeIfPresent(String.self, forKey: .waiting)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(title, forKey: .title)
        try c.encode(app, forKey: .app)
        try c.encode(trigger, forKey: .trigger)
        try c.encode(startedAt, forKey: .startedAt)
        try c.encode(endedAt, forKey: .endedAt)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(error, forKey: .error)
        try c.encodeIfPresent(docUrl, forKey: .docUrl)
        try c.encode(todoCount, forKey: .todoCount)
        try c.encodeIfPresent(waiting, forKey: .waiting)
    }
}

/// A meeting with its calendar match, transcript and notes.
public struct MeetingDetail: Codable, Sendable, Hashable, Equatable {
    public let id: String
    public let title: String
    public let app: String
    public let trigger: MeetingTrigger
    public let startedAt: Int
    public let endedAt: Int
    public let status: MeetingStatus
    public let error: String?
    public let docUrl: String?
    public let todoCount: Int
    public let waiting: String?
    public let attendees: [MeetingAttendee]
    public let speakers: [MeetingSpeaker]
    public let segments: [MeetingSegment]
    /// null until the pipeline writes the notes.
    public let notes: MeetingNotes?

    public init(
        id: String,
        title: String,
        app: String,
        trigger: MeetingTrigger,
        startedAt: Int,
        endedAt: Int,
        status: MeetingStatus,
        error: String?,
        docUrl: String?,
        todoCount: Int,
        waiting: String?,
        attendees: [MeetingAttendee],
        speakers: [MeetingSpeaker],
        segments: [MeetingSegment],
        notes: MeetingNotes?
    ) {
        self.id = id
        self.title = title
        self.app = app
        self.trigger = trigger
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.status = status
        self.error = error
        self.docUrl = docUrl
        self.todoCount = todoCount
        self.waiting = waiting
        self.attendees = attendees
        self.speakers = speakers
        self.segments = segments
        self.notes = notes
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case title
        case app
        case trigger
        case startedAt
        case endedAt
        case status
        case error
        case docUrl
        case todoCount
        case waiting
        case attendees
        case speakers
        case segments
        case notes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // A detail is a summary plus the transcript; the summary's tolerance applies to both.
        let summary = try MeetingSummary(from: decoder)
        id = summary.id
        title = summary.title
        app = summary.app
        trigger = summary.trigger
        startedAt = summary.startedAt
        endedAt = summary.endedAt
        status = summary.status
        error = summary.error
        docUrl = summary.docUrl
        todoCount = summary.todoCount
        waiting = summary.waiting
        attendees = try c.decodeIfPresent([MeetingAttendee].self, forKey: .attendees) ?? []
        speakers = try c.decodeIfPresent([MeetingSpeaker].self, forKey: .speakers) ?? []
        segments = try c.decodeIfPresent([MeetingSegment].self, forKey: .segments) ?? []
        notes = try c.decodeIfPresent(MeetingNotes.self, forKey: .notes)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(title, forKey: .title)
        try c.encode(app, forKey: .app)
        try c.encode(trigger, forKey: .trigger)
        try c.encode(startedAt, forKey: .startedAt)
        try c.encode(endedAt, forKey: .endedAt)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(error, forKey: .error)
        try c.encodeIfPresent(docUrl, forKey: .docUrl)
        try c.encode(todoCount, forKey: .todoCount)
        try c.encodeIfPresent(waiting, forKey: .waiting)
        try c.encode(attendees, forKey: .attendees)
        try c.encode(speakers, forKey: .speakers)
        try c.encode(segments, forKey: .segments)
        try c.encodeIfPresent(notes, forKey: .notes)
    }
}

/// `GET /api/meetings` -> `{ meetings }`.
public struct MeetingsResponse: Codable, Sendable, Hashable, Equatable {
    public let meetings: [MeetingSummary]

    public init(meetings: [MeetingSummary]) {
        self.meetings = meetings
    }
}

/// `GET /api/meetings/:id` and `PATCH /api/meetings/:id/speakers/:label` -> `{ meeting }`.
public struct MeetingEnvelope: Codable, Sendable, Hashable, Equatable {
    public let meeting: MeetingDetail

    public init(meeting: MeetingDetail) {
        self.meeting = meeting
    }
}
