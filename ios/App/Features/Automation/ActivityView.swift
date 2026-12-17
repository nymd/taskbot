import SwiftUI
import TaskbotKit

/// The activity feed: the tool calls taskbot's own turns made, newest first.
struct ActivityView: View {
    @Environment(AppSession.self) private var session
    let model: AutomationModel

    var body: some View {
        List {
            switch model.activityState {
            case .loading:
                Text("Loading…")
                    .foregroundStyle(Theme.textSecondary)
            case .failed(let message):
                AutomationFooterText(text: message, tone: .danger)
            case .loaded(let entries):
                if entries.isEmpty {
                    EmptyStateView(
                        symbol: "clock",
                        title: "No self-initiated activity yet.",
                        message: nil
                    )
                } else {
                    Section {
                        ForEach(entries, id: \.id) { entry in
                            AutomationActivityRow(entry: entry)
                        }
                    } header: {
                        Text("Recent activity")
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Activity")
        .refreshable {
            await model.reload()
        }
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            model.clearActionError(for: .activity)
        }
    }
}

/// One activity row: which bot did what, and whether taskbot allowed, asked or blocked it.
struct AutomationActivityRow: View {
    let entry: AutomationActivityEntry

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            Text("\(entry.botName) · \(entry.tool)")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.textPrimary)
            HStack(spacing: Spacing.s) {
                Text(decisionLabel)
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
                if entry.origin == .selfOrigin || entry.origin == .routine {
                    StatusPill(text: entry.origin == .selfOrigin ? "On its own" : "Routine")
                }
                Spacer()
                Text(Formatting.relativeShort(entry.at))
                    .font(.footnote)
                    .foregroundStyle(Theme.textTertiary)
            }
        }
        .padding(.vertical, Spacing.xs)
    }

    private var decisionLabel: String {
        switch entry.decision {
        case .allow: return "Allowed"
        case .ask: return "Asked first"
        case .block: return "Blocked"
        case .unknown: return "Unknown"
        }
    }
}

#Preview {
    NavigationStack {
        ActivityView(model: AutomationModel())
    }
    .environment(AppSession())
}
