import Foundation
import Observation
import TaskbotKit

/// The Meetings screen's state: the list, the meeting opened in the detail, and the actions.
/// The detail is kept here rather than in the pushed view so the root can refresh it when the
/// server sends a `meetings` event.
@MainActor
@Observable
final class MeetingsModel {
    private(set) var meetings: [MeetingSummary] = []
    private(set) var isLoading = false
    /// true once a list load has succeeded; the empty state is only shown afterwards.
    private(set) var hasLoaded = false
    var loadError: String?

    /// The meeting the detail shows, and how its load went.
    private(set) var detail: MeetingDetail?
    private(set) var isDetailLoading = false
    var detailError: String?
    var detailNotFound = false

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?

    func setClient(_ client: TaskbotClient?) {
        self.client = client
    }

    /// Sets the list without a client; the previews use it.
    func loadForPreview(_ meetings: [MeetingSummary]) {
        self.meetings = Self.sorted(meetings)
        hasLoaded = true
    }

    /// The newest meeting first, as the web sorts them.
    static func sorted(_ meetings: [MeetingSummary]) -> [MeetingSummary] {
        meetings.sorted { $0.startedAt > $1.startedAt }
    }

    /// The chip text: a waiting reason overrides the status, exactly as the web does.
    static func statusLabel(for meeting: MeetingSummary) -> String {
        if let waiting = meeting.waiting, !waiting.isEmpty {
            return "Waiting for model"
        }
        return statusLabel(meeting.status)
    }

    static func statusLabel(_ status: MeetingStatus) -> String {
        switch status {
        case .queued: return "Queued"
        case .transcribing: return "Transcribing"
        case .naming: return "Naming speakers"
        case .extracting: return "Writing notes"
        case .saving: return "Saving"
        case .publishing: return "Uploading"
        case .done: return "Done"
        case .failed: return "Failed"
        case .unknown: return "Processing"
        }
    }

    /// A meeting is only offered a retry once it has failed.
    static func canRetry(_ status: MeetingStatus) -> Bool {
        status == .failed
    }

    static func errorMessage(from error: Error, fallback: String) -> String {
        guard let error = error as? TaskbotError else { return fallback }
        switch error {
        case .conflict(let message), .server(_, let message):
            return message.isEmpty ? fallback : message
        case .unauthorized, .notFound, .decoding, .transport:
            return fallback
        }
    }

    func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }

    // MARK: - loading

    /// Bumped on every load so a cancelled or superseded request never writes its result.
    private var reloadGeneration = 0
    private var detailGeneration = 0

    func reload() async {
        guard let client else { return }
        reloadGeneration += 1
        let generation = reloadGeneration
        isLoading = true
        defer {
            // Only the newest request clears the spinner; a superseded one leaves it to its
            // replacement, and a cancelled one still clears it so it never sticks.
            if generation == reloadGeneration { isLoading = false }
        }
        do {
            let meetings = try await client.meetings()
            guard generation == reloadGeneration, !Task.isCancelled else { return }
            self.meetings = Self.sorted(meetings)
            loadError = nil
            hasLoaded = true
        } catch is CancellationError {
            // A cancelled request leaves the state alone.
        } catch {
            guard generation == reloadGeneration, !Task.isCancelled else { return }
            loadError = Self.errorMessage(from: error, fallback: "Could not load meetings.")
            handleUnauthorizedIfNeeded(error)
        }
    }

    func open(id: String) async {
        detail = nil
        detailError = nil
        detailNotFound = false
        await loadDetail(id: id)
    }

    func closeDetail() {
        detail = nil
        detailError = nil
        detailNotFound = false
    }

    func loadDetail(id: String? = nil) async {
        guard let client else { return }
        let meetingID = id ?? detail?.id
        guard let meetingID else { return }
        detailGeneration += 1
        let generation = detailGeneration
        isDetailLoading = true
        defer {
            if generation == detailGeneration { isDetailLoading = false }
        }
        do {
            let meeting = try await client.meeting(id: meetingID)
            guard generation == detailGeneration, !Task.isCancelled else { return }
            detail = meeting
            detailError = nil
            detailNotFound = false
        } catch TaskbotError.notFound {
            guard generation == detailGeneration, !Task.isCancelled else { return }
            detail = nil
            detailError = nil
            detailNotFound = true
        } catch is CancellationError {
            // A cancelled request leaves the state alone.
        } catch {
            guard generation == detailGeneration, !Task.isCancelled else { return }
            if detail == nil {
                detailError = Self.errorMessage(from: error, fallback: "Could not load the meeting.")
            }
            handleUnauthorizedIfNeeded(error)
        }
    }

    // MARK: - actions

    /// Renames a speaker. The server rewrites the notes and refreshes the Doc, and answers with
    /// the fresh meeting.
    @discardableResult
    func renameSpeaker(label: String, name: String) async throws -> MeetingDetail {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        let id = try meetingID()
        let updated = try await client.renameMeetingSpeaker(id: id, label: label, name: name)
        // Only adopt the result when the renamed meeting is still the open one.
        if detail?.id == id {
            detail = updated
        }
        return updated
    }

    /// Retries a failed meeting; the meeting goes back to the step that failed.
    func retry() async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        try await client.retryMeeting(id: try meetingID())
        await reload()
        await loadDetail()
    }

    /// Deletes the meeting. The Google Doc stays in Drive.
    func delete() async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        let meetingID = try meetingID()
        try await client.deleteMeeting(id: meetingID)
        meetings.removeAll { $0.id == meetingID }
        closeDetail()
    }

    private func meetingID() throws -> String {
        guard let id = detail?.id else { throw TaskbotError.transport("No meeting is open.") }
        return id
    }
}
