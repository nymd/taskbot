import SwiftUI
import Foundation
import TaskbotKit

/// The meeting list: one row per meeting, newest first, with pull to refresh.
struct MeetingListView: View {
    @Environment(AppSession.self) private var session

    let model: MeetingsModel
    @Binding var opened: MeetingTarget?

    var body: some View {
        VStack(spacing: 0) {
            if let error = model.loadError {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Spacing.l)
                    .padding(.vertical, Spacing.s)
            }
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.background)
        .navigationTitle("Meetings")
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            if case .signedIn(let client) = session.state {
                model.setClient(client)
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        if model.isLoading && model.meetings.isEmpty {
            ProgressView("Loading…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if model.meetings.isEmpty {
            EmptyStateView(
                symbol: "doc.text",
                title: "No meetings yet.",
                message: "Start one with \"python3 -m meetrec start\" from the meetrec checkout, or join a Zoom or Meet call and it starts by itself."
            )
        } else {
            list
        }
    }

    private var list: some View {
        List {
            ForEach(model.meetings, id: \.id) { meeting in
                Button {
                    opened = MeetingTarget(id: meeting.id)
                } label: {
                    MeetingsRow(meeting: meeting)
                }
                .buttonStyle(.plain)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .refreshable {
            await model.reload()
        }
    }
}

/// One row: title, date, time, duration, app, to-do count, status and the doc link.
private struct MeetingsRow: View {
    let meeting: MeetingSummary

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            HStack(alignment: .firstTextBaseline, spacing: Spacing.s) {
                Text(title)
                    .font(.body)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1)
                Spacer(minLength: Spacing.s)
                StatusPill(text: statusText, tone: statusTone)
            }
            Text(metaLine)
                .font(.footnote)
                .foregroundStyle(Theme.textSecondary)
                .lineLimit(2)
            if let docURL {
                Link(destination: docURL) {
                    Text("Open doc")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(Theme.link)
                }
            }
        }
        .padding(.vertical, Spacing.s)
        .contentShape(Rectangle())
    }

    private var title: String {
        meeting.title.isEmpty ? "Untitled meeting" : meeting.title
    }

    private var statusText: String {
        MeetingsModel.statusLabel(for: meeting)
    }

    private var statusTone: PillTone {
        switch meeting.status {
        case .done: return .ready
        case .failed: return .danger
        default: return .neutral
        }
    }

    private var metaLine: String {
        var parts = [
            Formatting.shortDate(meeting.startedAt),
            clockLabel,
            durationLabel,
            meeting.app,
        ]
        if meeting.todoCount > 0 {
            parts.append("\(meeting.todoCount) to-dos")
        }
        return parts.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private var clockLabel: String {
        let formatter = DateFormatter()
        formatter.timeStyle = .short
        formatter.dateStyle = .none
        return formatter.string(from: Date(timeIntervalSince1970: TimeInterval(meeting.startedAt) / 1000))
    }

    /// The web's duration wording: "12 min", or "1 h 05 min" over an hour.
    private var durationLabel: String {
        let minutes = Int(((Double(meeting.endedAt) - Double(meeting.startedAt)) / 60_000).rounded())
        if minutes < 60 {
            return "\(max(minutes, 0)) min"
        }
        return "\(minutes / 60) h \(String(minutes % 60).padStart(2, "0")) min"
    }

    private var docURL: URL? {
        guard let docUrl = meeting.docUrl, !docUrl.isEmpty else { return nil }
        return URL(string: docUrl)
    }
}

/// The meeting the detail screen shows.
struct MeetingTarget: Hashable, Identifiable {
    let id: String
}

#Preview {
    NavigationStack {
        MeetingListView(model: MeetingsListPreviewStub.model(), opened: .constant(nil))
    }
    .environment(AppSession())
}

/// Stub meetings for the preview; no network.
@MainActor
private enum MeetingsListPreviewStub {
    static func model() -> MeetingsModel {
        let model = MeetingsModel()
        let now = Int(Date().timeIntervalSince1970 * 1000)
        let summary = MeetingSummary(
            id: "mtg_1", title: "Weekly sync", app: "Zoom", trigger: .auto,
            startedAt: now - 3_600_000, endedAt: now - 1_800_000, status: .done,
            error: nil, docUrl: nil, todoCount: 2, waiting: nil
        )
        // `meetings` is private to the model, so the preview goes through the same setter.
        model.loadForPreview([summary])
        return model
    }
}

extension MeetingsModel {
    /// Sets the list without a client; the preview uses it.
    func loadForPreview(_ meetings: [MeetingSummary]) {
        meetings = Self.sorted(meetings)
    }
}
