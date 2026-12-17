import Foundation

/// The meeting routes of `GET /api/meetings` and friends.
extension TaskbotClient {
    /// `GET /api/meetings` -> `{ meetings }`, newest first.
    public func meetings() async throws -> [MeetingSummary] {
        let response: MeetingsResponse = try await send(path: "/meetings", method: "GET")
        return response.meetings
    }

    /// `GET /api/meetings/:id` -> `{ meeting }`. Throws `.notFound` for an id this user does not own.
    public func meeting(id: String) async throws -> MeetingDetail {
        let response: MeetingEnvelope = try await send(path: "/meetings/\(Self.escaped(id))", method: "GET")
        return response.meeting
    }

    /// `PATCH /api/meetings/:id/speakers/:label` with `{ name }` -> `{ meeting }`.
    /// The rename also teaches taskbot this voice for future meetings and refreshes the Doc.
    public func renameMeetingSpeaker(id: String, label: String, name: String) async throws -> MeetingDetail {
        struct Body: Encodable { let name: String }
        let response: MeetingEnvelope = try await send(
            path: "/meetings/\(Self.escaped(id))/speakers/\(Self.escaped(label))",
            method: "PATCH",
            body: Body(name: name)
        )
        return response.meeting
    }

    /// `POST /api/meetings/:id/retry` -> `{ ok }`. Throws `.conflict(_)` when the meeting did not fail.
    public func retryMeeting(id: String) async throws {
        let response: OkResponse = try await send(
            path: "/meetings/\(Self.escaped(id))/retry",
            method: "POST"
        )
        _ = response
    }

    /// `DELETE /api/meetings/:id` -> `{ ok }`. The Google Doc stays in Drive.
    public func deleteMeeting(id: String) async throws {
        let response: OkResponse = try await send(path: "/meetings/\(Self.escaped(id))", method: "DELETE")
        _ = response
    }
}
