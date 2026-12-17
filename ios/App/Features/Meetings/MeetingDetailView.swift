import SwiftUI
import Foundation
import TaskbotKit

/// The meeting detail: the header with the doc link, retry and delete, then attendees, speakers,
/// notes and the transcript, as the web's detail pane shows them.
struct MeetingDetailView: View {
    @Environment(AppSession.self) private var session

    let meetingID: String
    let model: MeetingsModel
    /// Cleared when the meeting is deleted, so the stack goes back to the list.
    @Binding var opened: MeetingTarget?

    @State private var showDeleteConfirm = false
    @State private var isRetrying = false
    @State private var isDeleting = false
    @State private var deleteStarted = false
    @State private var actionError: String?

    @Environment(\.scenePhase) private var scenePhase

    private var meeting: MeetingDetail? {
        // The detail slot can briefly hold the previous meeting while this screen's load is in
        // flight; only this screen's own meeting is shown and acted on.
        guard let detail = model.detail, detail.id == meetingID else { return nil }
        return detail
    }

    var body: some View {
        Group {
            if let meeting {
                content(meeting)
            } else if model.detailNotFound && model.detail == nil {
                EmptyStateView(symbol: "doc.text", title: "Meeting not found.")
            } else if let error = model.detailError {
                VStack(spacing: Spacing.m) {
                    Text(error)
                        .font(.subheadline)
                        .foregroundStyle(Theme.textSecondary)
                        .multilineTextAlignment(.center)
                    SecondaryButton(title: "Try again") {
                        retryLoad()
                    }
                    .frame(maxWidth: 240)
                }
                .padding(Spacing.xl)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ProgressView("Loading…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Theme.background)
        .navigationTitle(title(of: meeting))
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog(
            "Delete this meeting?",
            isPresented: $showDeleteConfirm,
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                deleteMeeting()
            }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("The Google Doc stays in Drive.")
        }
        .alert(
            "Meeting",
            isPresented: Binding(get: { actionError != nil }, set: { if !$0 { actionError = nil } }),
            presenting: actionError
        ) { _ in
            Button("OK", role: .cancel) { actionError = nil }
        } message: {
            Text($0)
        }
        .task(id: meetingID) {
            model.onUnauthorized = { session.handleUnauthorized() }
            if case .signedIn(let client) = session.state {
                model.setClient(client)
            }
            await model.open(id: meetingID)
        }
        .task(id: session.isSignedIn) {
            await listenToEvents()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await refreshOpenMeeting() }
            }
        }
    }

    /// Refreshes the open meeting and the list when the app comes back to the foreground.
    private func refreshOpenMeeting() async {
        guard case .signedIn(let client) = session.state else { return }
        model.setClient(client)
        await model.loadDetail(id: meetingID)
        await model.reload()
    }

    /// A `meetings` event means the pipeline moved: reload this meeting and the list. The root
    /// view's listener stops while the detail is pushed, so the detail listens itself.
    private func listenToEvents() async {
        guard case .signedIn = session.state else { return }
        for await event in session.events() {
            if case .meetings = event {
                guard !deleteStarted else { continue }
                guard case .signedIn(let client) = session.state else { continue }
                model.setClient(client)
                await model.loadDetail(id: meetingID)
                await model.reload()
            }
        }
    }

    // MARK: - content

    @ViewBuilder
    private func content(_ meeting: MeetingDetail) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.l) {
                header(meeting)

                if model.isDetailLoading && meeting.segments.isEmpty {
                    ProgressView()
                        .frame(maxWidth: .infinity)
                }

                if !meeting.attendees.isEmpty {
                    attendeesSection(meeting.attendees)
                }
                speakersSection(meeting)
                if let notes = meeting.notes {
                    notesSection(notes)
                }
                transcriptSection(meeting)
            }
            .padding(.horizontal, Spacing.l)
            .padding(.vertical, Spacing.m)
        }
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .refreshable {
            await model.loadDetail(id: meetingID)
        }
    }

    @ViewBuilder
    private func header(_ meeting: MeetingDetail) -> some View {
        Card {
            if let docURL = docURL(of: meeting) {
                Link(destination: docURL) {
                    Text("Open doc")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.link)
                }
            }

            if meeting.status == .failed {
                if let error = meeting.error, !error.isEmpty {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                }
                SecondaryButton(title: "Retry", enabled: !isRetrying) {
                    retryMeeting()
                }
            }

            SecondaryButton(title: "Delete", enabled: !isDeleting, role: .destructive) {
                showDeleteConfirm = true
            }
        }
    }

    // MARK: - attendees

    private func attendeesSection(_ attendees: [MeetingAttendee]) -> some View {
        Card {
            SectionHeader(title: "Attendees", count: attendees.count)
                .padding(.horizontal, 0)
                .padding(.top, 0)
            ForEach(Array(ordered(attendees).enumerated()), id: \.offset) { _, attendee in
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: Spacing.s) {
                        Text(attendee.name ?? attendee.email)
                            .font(.subheadline)
                            .foregroundStyle(Theme.textPrimary)
                        if attendee.isSelf {
                            StatusPill(text: "You")
                        }
                        if attendee.organizer {
                            StatusPill(text: "Organizer")
                        }
                        if case .value(let response) = attendee.response, response != .unknown {
                            StatusPill(text: responseLabel(response), tone: responseTone(response))
                        }
                        if attendee.response == .none {
                            StatusPill(text: "No response")
                        }
                    }
                    if let name = attendee.name, !name.isEmpty {
                        Text(attendee.email)
                            .font(.caption)
                            .foregroundStyle(Theme.textTertiary)
                    }
                }
                .padding(.vertical, Spacing.xs)
            }
        }
    }

    /// Accepted first, then maybe, then no answer, then declined — the web's order.
    private func ordered(_ attendees: [MeetingAttendee]) -> [MeetingAttendee] {
        attendees.enumerated().sorted { lhs, rhs in
            let left = orderRank(lhs.element.response)
            let right = orderRank(rhs.element.response)
            return left == right ? lhs.offset < rhs.offset : left < right
        }
        .map(\.element)
    }

    private func orderRank(_ response: MeetingAttendeeResponse) -> Int {
        switch response {
        case .value(.accepted): return 0
        case .value(.tentative): return 1
        case .value(.needsAction), .value(.unknown), .none: return 2
        case .absent: return 3
        case .value(.declined): return 4
        }
    }

    private func responseLabel(_ response: MeetingResponse) -> String {
        switch response {
        case .accepted: return "Yes"
        case .tentative: return "Maybe"
        case .declined: return "No"
        case .needsAction, .unknown: return "No response"
        }
    }

    private func responseTone(_ response: MeetingResponse) -> PillTone {
        switch response {
        case .accepted: return .ready
        case .declined: return .danger
        default: return .neutral
        }
    }

    // MARK: - speakers

    private func speakersSection(_ meeting: MeetingDetail) -> some View {
        Card {
            SectionHeader(title: "Speakers", count: meeting.speakers.count)
                .padding(.horizontal, 0)
                .padding(.top, 0)
            if meeting.speakers.isEmpty {
                Text("No speakers.")
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            }
            ForEach(meeting.speakers, id: \.label) { speaker in
                MeetingsSpeakerRow(speaker: speaker) { name in
                    do {
                        try await model.renameSpeaker(id: meetingID, label: speaker.label, name: name)
                    } catch {
                        await model.handleUnauthorizedIfNeeded(error)
                        throw error
                    }
                }
            }
            Text("Renaming teaches taskbot this voice for future meetings, and the Doc is updated.")
                .font(.caption)
                .foregroundStyle(Theme.textTertiary)
        }
    }

    // MARK: - notes

    private func notesSection(_ notes: MeetingNotes) -> some View {
        Card {
            SectionHeader(title: "Notes")
                .padding(.horizontal, 0)
                .padding(.top, 0)
            if let headline = notes.headline, !headline.isEmpty {
                Text(headline)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.textPrimary)
            }
            if !notes.summary.isEmpty {
                Text(notes.summary)
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            }
            bulletGroup("Decisions", notes.decisions)
            if !notes.actionItems.isEmpty {
                Text("Action items")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.textSecondary)
                ForEach(Array(notes.actionItems.enumerated()), id: \.offset) { _, item in
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(item.mine ? "You" : item.owner): \(item.task)")
                            .font(.footnote)
                            .foregroundStyle(Theme.textPrimary)
                        if let due = item.due, !due.isEmpty {
                            Text("due \(due)")
                                .font(.caption)
                                .foregroundStyle(Theme.textTertiary)
                        }
                    }
                }
            }
            bulletGroup("Facts", notes.facts)
            if let mentions = notes.mentions, !mentions.isEmpty {
                Text("Tools and sites mentioned")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.textSecondary)
                ForEach(Array(mentions.enumerated()), id: \.offset) { _, mention in
                    VStack(alignment: .leading, spacing: 2) {
                        if let url = mention.url, let destination = URL(string: url), url.lowercased().hasPrefix("http") {
                            Link(destination: destination) {
                                Text(mention.name)
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(Theme.link)
                            }
                        } else {
                            Text(mention.name)
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(Theme.textPrimary)
                        }
                        Text(mention.said)
                            .font(.caption)
                            .foregroundStyle(Theme.textSecondary)
                    }
                }
            }
        }
    }

    private func bulletGroup(_ title: String, _ items: [String]) -> some View {
        Group {
            if !items.isEmpty {
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.textSecondary)
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    Text("• \(item)")
                        .font(.footnote)
                        .foregroundStyle(Theme.textPrimary)
                }
            }
        }
    }

    // MARK: - transcript

    private func transcriptSection(_ meeting: MeetingDetail) -> some View {
        Card {
            DisclosureGroup("Transcript") {
                VStack(alignment: .leading, spacing: Spacing.s) {
                    ForEach(Array(meeting.segments.enumerated()), id: \.offset) { index, segment in
                        VStack(alignment: .leading, spacing: 2) {
                            Text("[\(transcriptTime(segment.start))] \(speakerName(for: segment, in: meeting.speakers)):")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Theme.textSecondary)
                            Text(segment.text)
                                .font(.footnote)
                                .foregroundStyle(Theme.textPrimary)
                        }
                        .id(index)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, Spacing.s)
            }
            .font(.subheadline.weight(.semibold))
        }
    }

    /// "m:ss" or "h:mm:ss", counted from the start of the recording in seconds.
    private func transcriptTime(_ seconds: Double) -> String {
        let total = Int(seconds.rounded(.down))
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let secs = total % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, secs)
        }
        return String(format: "%d:%02d", minutes, secs)
    }

    /// The microphone is the user; an unnamed speaker keeps its label.
    private func speakerName(for segment: MeetingSegment, in speakers: [MeetingSpeaker]) -> String {
        if segment.stream == .mic {
            return "You"
        }
        if let match = speakers.first(where: { $0.label == segment.speaker }) {
            return meetingsDisplayName(match)
        }
        return segment.speaker
    }

    // MARK: - actions

    private func retryLoad() {
        Task {
            do {
                await model.loadDetail(id: meetingID)
                actionError = nil
            }
        }
    }

    private func retryMeeting() {
        guard !isRetrying else { return }
        isRetrying = true
        Task {
            defer { isRetrying = false }
            do {
                try await model.retry(id: meetingID)
                actionError = nil
            } catch {
                actionError = MeetingsModel.errorMessage(from: error, fallback: "Could not retry the meeting.")
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    private func deleteMeeting() {
        guard !isDeleting else { return }
        isDeleting = true
        deleteStarted = true
        Task {
            defer { isDeleting = false }
            do {
                try await model.delete(id: meetingID)
                actionError = nil
                // Clear the target first so the stack pops to the list before this screen
                // disappears, instead of flashing "Meeting not found." while popping.
                opened = nil
            } catch {
                deleteStarted = false
                actionError = MeetingsModel.errorMessage(from: error, fallback: "Could not delete the meeting.")
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    // MARK: - shared

    private func title(of meeting: MeetingDetail?) -> String {
        guard let title = meeting?.title, !title.isEmpty else { return "Meeting" }
        return title
    }

    private func docURL(of meeting: MeetingDetail) -> URL? {
        guard let docUrl = meeting.docUrl, !docUrl.isEmpty else { return nil }
        return URL(string: docUrl)
    }
}

/// The name a speaker is shown under: their name, or "Speaker 2" for an unnamed label.
private func meetingsDisplayName(_ speaker: MeetingSpeaker) -> String {
    if let name = speaker.name, !name.isEmpty {
        return name
    }
    return "Speaker \(speaker.label.replacingOccurrences(of: "S", with: ""))"
}

/// One speaker with a rename control.
private struct MeetingsSpeakerRow: View {
    let speaker: MeetingSpeaker
    let rename: @Sendable (String) async throws -> Void

    @State private var isEditing = false
    @State private var name = ""
    @State private var isSaving = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            HStack(alignment: .firstTextBaseline, spacing: Spacing.s) {
                Text(displayName)
                    .font(.subheadline)
                    .foregroundStyle(Theme.textPrimary)
                Spacer(minLength: Spacing.s)
                Text(talkTime)
                    .font(.caption)
                    .foregroundStyle(Theme.textTertiary)
            }
            Text(sourceLabel)
                .font(.caption)
                .foregroundStyle(Theme.textTertiary)

            if isEditing {
                TextField("Name", text: $name)
                    .textFieldStyle(.roundedBorder)
                    .submitLabel(.done)
                    .onSubmit { save() }
                HStack(spacing: Spacing.s) {
                    SecondaryButton(title: isSaving ? "Saving…" : "Save", enabled: !isSaving) {
                        save()
                    }
                    SecondaryButton(title: "Cancel", enabled: !isSaving) {
                        isEditing = false
                        error = nil
                    }
                }
                if let error {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(Theme.danger)
                }
            } else {
                Button {
                    begin()
                } label: {
                    Text("Rename")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.link)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.vertical, Spacing.xs)
    }

    private var displayName: String {
        meetingsDisplayName(speaker)
    }

    private var sourceLabel: String {
        switch speaker.source {
        case .some(.voiceprint): return "voice match"
        case .some(.llm): return "from the conversation"
        case .some(.user): return "named by you"
        case .some(.unknown), .none: return "unknown"
        }
    }

    private var talkTime: String {
        let minutes = Int((speaker.seconds / 60).rounded())
        if minutes < 60 {
            return "\(max(minutes, 0)) min"
        }
        return String(format: "%d h %02d min", minutes / 60, minutes % 60)
    }

    private func begin() {
        name = speaker.name ?? ""
        error = nil
        isEditing = true
    }

    private func save() {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isSaving else {
            isEditing = false
            return
        }
        isSaving = true
        Task {
            defer { isSaving = false }
            do {
                try await rename(trimmed)
                isEditing = false
                error = nil
            } catch {
                self.error = MeetingsModel.errorMessage(from: error, fallback: "Could not rename the speaker.")
            }
        }
    }
}
