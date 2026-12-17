import Foundation
import Testing

@testable import TaskbotKit

/// The meetings routes and their models, shaped from `server/src/routes-meetings.ts` and
/// `server/src/types.ts`. These share the stub's static state, so they live in `StubbedTests`.
extension StubbedTests {
    /// `toSummary` in routes-meetings.ts: a finished meeting with a doc and two to-dos.
    private static let summaryJSON = """
    {"id":"mtg_20250101-090000","title":"Weekly sync","app":"Zoom","trigger":"auto",
     "startedAt":1735722000000,"endedAt":1735725600000,"status":"done","error":null,
     "docUrl":"https://docs.google.com/document/d/doc_1/edit","todoCount":2,"waiting":null}
    """

    /// `toDetail` in routes-meetings.ts: everything the detail screen shows.
    private static let detailJSON = """
    {"id":"mtg_20250101-090000","title":"Weekly sync","app":"Zoom","trigger":"auto",
     "startedAt":1735722000000,"endedAt":1735725600000,"status":"done","error":null,
     "docUrl":"https://docs.google.com/document/d/doc_1/edit","todoCount":1,"waiting":null,
     "attendees":[{"name":"Alex Rivera","email":"alex@example.com","self":true,"response":"accepted","organizer":true},
                  {"name":null,"email":"sam@example.com","self":false,"response":null},
                  {"email":"pat@example.com","self":false}],
     "speakers":[{"label":"S1","name":"Alex Rivera","source":"voiceprint","seconds":120.5},
                 {"label":"S2","name":null,"source":null,"seconds":0}],
     "segments":[{"stream":"mic","speaker":"S1","start":0.25,"end":4.75,"text":"Morning everyone."},
                 {"stream":"remote","speaker":"S2","start":4.75,"end":9.0,"text":"Hi."}],
     "notes":{"title":"Weekly sync","headline":"Quarterly plan agreed",
              "summary":"The team agreed the plan.","decisions":["Ship on Friday"],
              "facts":["Budget is 40k"],"actionItems":[
                {"owner":"Alex Rivera","task":"Send the summary","due":"Friday","mine":true,"evidence":"I'll send it"},
                {"owner":"Sam","task":"Book the room","due":null,"mine":false,"evidence":"Can you book it?"}],
              "mentions":[{"name":"Zoom","url":"https://zoom.us","said":"We will keep using it.","query":"Zoom"}]}}
    """

    // MARK: - list request

    @Test func meetingsMeetingsListIsAGetOnTheMeetingsPath() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"meetings":[\#(Self.summaryJSON)]}"#)
            let client = makeStubClient()
            let meetings = try await client.meetings()
            #expect(meetings.count == 1)
            #expect(meetings.first?.id == "mtg_20250101-090000")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/meetings")
            #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token-123")
        }
    }

    @Test func meetingsMeetingDetailIsAGetOnTheMeetingPath() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"meeting":\#(Self.detailJSON)}"#)
            let client = makeStubClient()
            let detail = try await client.meeting(id: "mtg_20250101-090000")
            #expect(detail.attendees.count == 3)
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "GET")
            #expect(request.url?.path == "/api/meetings/mtg_20250101-090000")
        }
    }

    @Test func meetingsMissingMeetingIsNotFound() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 404, json: #"{"error":"not found"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.notFound) {
                _ = try await client.meeting(id: "mtg_missing")
            }
        }
    }

    // MARK: - rename

    @Test func meetingsRenameMeetingSpeakerSendsNameAndReturnsTheMeeting() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"meeting":\#(Self.detailJSON)}"#)
            let client = makeStubClient()
            let detail = try await client.renameMeetingSpeaker(id: "mtg_1", label: "S2", name: "Sam Lee")
            #expect(detail.id == "mtg_20250101-090000")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "PATCH")
            #expect(request.url?.path == "/api/meetings/mtg_1/speakers/S2")
            let body = StubURLProtocol.bodies.first ?? Data()
            let object = try JSONSerialization.jsonObject(with: body)
            #expect((object as? [String: String])?["name"] == "Sam Lee")
        }
    }

    // MARK: - retry and delete

    @Test func meetingsRetryMeetingPostsToTheRetryRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.retryMeeting(id: "mtg_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/api/meetings/mtg_1/retry")
        }
    }

    @Test func meetingsRetryOnAMeetingThatDidNotFailIsAConflict() async throws {
        try await withStub {
            StubURLProtocol.enqueue(status: 409, json: #"{"error":"not failed"}"#)
            let client = makeStubClient()
            await #expect(throws: TaskbotError.conflict("not failed")) {
                try await client.retryMeeting(id: "mtg_1")
            }
        }
    }

    @Test func meetingsDeleteMeetingDeletesTheMeetingRoute() async throws {
        try await withStub {
            StubURLProtocol.enqueue(json: #"{"ok":true}"#)
            let client = makeStubClient()
            try await client.deleteMeeting(id: "mtg_1")
            let request = try #require(StubURLProtocol.requests.first)
            #expect(request.httpMethod == "DELETE")
            #expect(request.url?.path == "/api/meetings/mtg_1")
        }
    }

    // MARK: - models

    @Test func meetingsMeetingSummaryDecodes() throws {
        let meetings = try decodeFixture(#"{"meetings":[\#(Self.summaryJSON)]}"#, as: MeetingsResponse.self)
        let summary = try #require(meetings.meetings.first)
        #expect(summary.id == "mtg_20250101-090000")
        #expect(summary.title == "Weekly sync")
        #expect(summary.app == "Zoom")
        #expect(summary.trigger == .auto)
        #expect(summary.startedAt == 1735722000000)
        #expect(summary.endedAt == 1735725600000)
        #expect(summary.status == .done)
        #expect(summary.error == nil)
        #expect(summary.docUrl == "https://docs.google.com/document/d/doc_1/edit")
        #expect(summary.todoCount == 2)
        #expect(summary.waiting == nil)
    }

    @Test func meetingsMeetingSummaryCarriesTheWaitingReasonAndTheError() throws {
        let json = """
        {"id":"mtg_1","title":"","app":"","trigger":"manual","startedAt":1,"endedAt":2,
         "status":"naming","error":null,"docUrl":null,"todoCount":0,"waiting":"waiting for the model"}
        """
        let summary = try decodeFixture(json, as: MeetingSummary.self)
        #expect(summary.title.isEmpty)
        #expect(summary.trigger == .manual)
        #expect(summary.status == .naming)
        #expect(summary.waiting == "waiting for the model")
        #expect(summary.docUrl == nil)

        let failed = """
        {"id":"mtg_2","title":"T","app":"Meet","trigger":"auto","startedAt":1,"endedAt":2,
         "status":"failed","error":"the model timed out","docUrl":null,"todoCount":0,"waiting":null}
        """
        let failedSummary = try decodeFixture(failed, as: MeetingSummary.self)
        #expect(failedSummary.status == .failed)
        #expect(failedSummary.error == "the model timed out")
    }

    @Test func meetingsMeetingSummaryUnknownEnumValuesDecodeToUnknown() throws {
        let json = """
        {"id":"mtg_1","title":"T","app":"Meet","trigger":"scheduled","startedAt":1,"endedAt":2,
         "status":"summarising","error":null,"docUrl":null,"todoCount":0,"waiting":null}
        """
        let summary = try decodeFixture(json, as: MeetingSummary.self)
        #expect(summary.status == .unknown)
        #expect(summary.trigger == .unknown)
    }

    @Test func meetingsMeetingDetailDecodes() throws {
        let detail = try decodeFixture(#"{"meeting":\#(Self.detailJSON)}"#, as: MeetingEnvelope.self).meeting
        #expect(detail.id == "mtg_20250101-090000")
        #expect(detail.status == .done)
        #expect(detail.todoCount == 1)
        #expect(detail.attendees.count == 3)
        #expect(detail.speakers.count == 2)
        #expect(detail.segments.count == 2)
        #expect(detail.notes?.headline == "Quarterly plan agreed")
        #expect(detail.notes?.decisions == ["Ship on Friday"])
        #expect(detail.notes?.facts == ["Budget is 40k"])
        #expect(detail.notes?.actionItems.first?.mine == true)
        #expect(detail.notes?.mentions?.first?.url == "https://zoom.us")
    }

    @Test func meetingsAttendeeResponseAbsentAndNullAreDifferent() throws {
        let detail = try decodeFixture(#"{"meeting":\#(Self.detailJSON)}"#, as: MeetingEnvelope.self).meeting
        let attendees = detail.attendees
        #expect(attendees[0].response == .value(.accepted))
        #expect(attendees[0].isSelf == true)
        #expect(attendees[0].organizer == true)
        #expect(attendees[0].name == "Alex Rivera")
        // The calendar reported no answer: the key is present and null.
        #expect(attendees[1].response == .none)
        #expect(attendees[1].name == nil)
        #expect(attendees[1].organizer == false)
        // The calendar never reported an answer: the key is absent.
        #expect(attendees[2].response == .absent)
    }

    @Test func meetingsUnknownAndKnownResponseValuesDecode() throws {
        let known = try decodeFixture(#"{"name":null,"email":"a@b.c","self":false,"response":"tentative"}"#, as: MeetingAttendee.self)
        #expect(known.response == .value(.tentative))
        let unknown = try decodeFixture(#"{"name":null,"email":"a@b.c","self":false,"response":"maybe"}"#, as: MeetingAttendee.self)
        #expect(unknown.response == .value(.unknown))
    }

    @Test func meetingsSpeakerNameAndSourceAreNullable() throws {
        let detail = try decodeFixture(#"{"meeting":\#(Self.detailJSON)}"#, as: MeetingEnvelope.self).meeting
        let speakers = detail.speakers
        #expect(speakers[0].name == "Alex Rivera")
        #expect(speakers[0].source == .voiceprint)
        #expect(speakers[1].name == nil)
        #expect(speakers[1].source == nil)
    }

    @Test func meetingsSegmentAndSpeakerTimesAreFractionalSeconds() throws {
        let detail = try decodeFixture(#"{"meeting":\#(Self.detailJSON)}"#, as: MeetingEnvelope.self).meeting
        let segment = try #require(detail.segments.first)
        #expect(segment.start == 0.25)
        #expect(segment.end == 4.75)
        #expect(segment.stream == .mic)
        let speaker = try #require(detail.speakers.first)
        #expect(speaker.seconds == 120.5)
    }

    @Test func meetingsTranscriptStreamAndSpeakerTolerateUnknownValues() throws {
        let json = """
        {"stream":"camera","speaker":"S9","start":1.5,"end":2.5,"text":"Hello"}
        """
        let segment = try decodeFixture(json, as: MeetingSegment.self)
        #expect(segment.stream == .unknown)
        #expect(segment.speaker == "S9")
    }

    @Test func meetingsMeetingWithoutNotesDecodesWithEmptyCollections() throws {
        let json = """
        {"id":"mtg_1","title":"T","app":"Meet","trigger":"auto","startedAt":1,"endedAt":2,
         "status":"transcribing","error":null,"docUrl":null,"todoCount":0,"waiting":null,
         "attendees":[],"speakers":[],"segments":[],"notes":null}
        """
        let processing = try decodeFixture(json, as: MeetingDetail.self)
        #expect(processing.notes == nil)
        #expect(processing.attendees.isEmpty)
        #expect(processing.speakers.isEmpty)
        #expect(processing.segments.isEmpty)
        #expect(processing.status == .transcribing)
    }

    @Test func meetingsNotesWithoutHeadlineOrMentionsDecode() throws {
        let json = """
        {"title":"T","summary":"Nothing agreed.","decisions":[],"facts":[],"actionItems":[]}
        """
        let notes = try decodeFixture(json, as: MeetingNotes.self)
        #expect(notes.headline == nil)
        #expect(notes.mentions == nil)
        #expect(notes.decisions.isEmpty)
        #expect(notes.actionItems.isEmpty)
    }

    @Test func meetingsUnknownFieldsAreIgnored() throws {
        let json = """
        {"id":"mtg_1","title":"T","app":"Meet","trigger":"auto","startedAt":1,"endedAt":2,
         "status":"done","error":null,"docUrl":null,"todoCount":0,"waiting":null,
         "attendees":[{"name":null,"email":"a@b.c","self":false,"future":true}],
         "speakers":[{"label":"S1","name":null,"source":null,"seconds":1,"voice":true}],
         "segments":[{"stream":"mic","speaker":"S1","start":0,"end":1,"text":"Hi","lang":"en"}],
         "notes":{"title":"T","summary":"","decisions":[],"facts":[],"actionItems":[],"score":9},
         "future":true}
        """
        let decoded = try decodeFixture(json, as: MeetingDetail.self)
        #expect(decoded.attendees.first?.email == "a@b.c")
        #expect(decoded.speakers.first?.seconds == 1)
        #expect(decoded.segments.first?.text == "Hi")
        #expect(decoded.notes?.title == "T")
    }
}
