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
            if let error = model.loadError, !model.meetings.isEmpty {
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
        if model.meetings.isEmpty {
            if let error = model.loadError {
                scrollableState {
                    errorState(error)
                }
            } else if model.hasLoaded {
                scrollableState {
                    EmptyStateView(
                        symbol: "doc.text",
                        title: "No meetings",
                        message: "Start one with \"python3 -m meetrec start\" from the meetrec checkout, or join a Zoom or Meet call and it starts by itself."
                    )
                }
            } else {
                scrollableState {
                    ProgressView("Loading…")
                        .frame(maxWidth: .infinity)
                }
            }
        } else {
            list
        }
    }

    /// Wraps a state in a scroll view so every state, not just the list, supports pull to refresh.
    @ViewBuilder
    private func scrollableState<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        ScrollView {
            content()
                .frame(maxWidth: .infinity)
        }
        .refreshable {
            await model.reload()
        }
    }

    private func errorState(_ message: String) -> some View {
        VStack(spacing: Spacing.m) {
            Text(message)
                .font(.subheadline)
                .foregroundStyle(Theme.textSecondary)
                .multilineTextAlignment(.center)
            SecondaryButton(title: "Retry") {
                Task { await model.reload() }
            }
            .frame(maxWidth: 240)
        }
        .padding(Spacing.xl)
    }

    private var list: some View {
        List {
            ForEach(model.meetings, id: \.id) { meeting in
                MeetingsRow(meeting: meeting) {
                    opened = MeetingTarget(id: meeting.id)
                }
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

/// One row: title, date, time, duration, app, to-do count, status and the doc link. The doc
/// link is a sibling of the open button, so tapping it never opens the detail.
private struct MeetingsRow: View {
    let meeting: MeetingSummary
    let open: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            Button(action: open) {
                rowText
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if let docURL {
                Link(destination: docURL) {
                    Text("Open doc")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(Theme.link)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.vertical, Spacing.s)
    }

    private var rowText: some View {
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
        }
        .frame(maxWidth: .infinity, alignment: .leading)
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
        return String(format: "%d h %02d min", minutes / 60, minutes % 60)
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
        model.loadForPreview([summary])
        return model
    }
}
