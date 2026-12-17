import SwiftUI
import TaskbotKit

/// The Automation screen: a list of subscreens, each of which loads its own data and writes only
/// when the user changes something. The shell (the More tab) provides the `NavigationStack`, so no
/// stack is added here; every subscreen pushes through `navigationDestination`.
struct AutomationRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = AutomationModel()

    /// Which subscreen is open, and the routine a delete confirmation is about.
    @State private var openScreen: AutomationScreen?

    var body: some View {
        List {
            Section("Autonomy") {
                AutomationNavigationRow(
                    title: "Pause",
                    subtitle: subtitle(for: .pause),
                    screen: .pause
                )
                AutomationNavigationRow(
                    title: "Activity",
                    subtitle: subtitle(for: .activity),
                    screen: .activity
                )
                AutomationNavigationRow(
                    title: "Background budget",
                    subtitle: subtitle(for: .budget),
                    screen: .budget
                )
                AutomationNavigationRow(
                    title: "Routines",
                    subtitle: subtitle(for: .routines),
                    screen: .routines
                )
            }
            Section("Proactive work") {
                AutomationNavigationRow(
                    title: "Briefings",
                    subtitle: subtitle(for: .briefings),
                    screen: .briefings
                )
                AutomationNavigationRow(
                    title: "Email and Drive scan",
                    subtitle: subtitle(for: .scanner),
                    screen: .scanner
                )
                AutomationNavigationRow(
                    title: "Check-ins",
                    subtitle: subtitle(for: .checkins),
                    screen: .checkins
                )
                AutomationNavigationRow(
                    title: "Notification hours",
                    subtitle: subtitle(for: .notificationHours),
                    screen: .notificationHours
                )
            }
            Section {
                AutomationNavigationRow(
                    title: "Permissions",
                    subtitle: "Read-only on the phone.",
                    screen: .permissions
                )
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .refreshable {
            await model.reload()
        }
        .navigationTitle("Automation")
        .navigationDestination(for: AutomationScreen.self) { screen in
            screenView(screen)
        }
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            if case .signedIn(let client) = session.state {
                model.setClient(client)
            }
        }
        .task {
            if case .signedIn(let client) = session.state {
                model.setClient(client)
            }
            model.startLoad()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, session.isSignedIn {
                Task { await model.reload() }
            }
        }
        .onChange(of: session.isSignedIn) { _, signedIn in
            if signedIn {
                Task { await model.reload() }
            } else {
                model.cancelLoad()
                model.setClient(nil)
            }
        }
    }

    /// The subscreen's own screen, built from the shared model.
    @ViewBuilder
    private func screenView(_ screen: AutomationScreen) -> some View {
        switch screen {
        case .pause:
            PauseView(model: model)
        case .activity:
            ActivityView(model: model)
        case .budget:
            BudgetView(model: model)
        case .routines:
            RoutinesView(model: model)
        case .briefings:
            BriefingsView(model: model)
        case .scanner:
            ScannerView(model: model)
        case .checkins:
            CheckinsView(model: model)
        case .notificationHours:
            NotificationHoursView(model: model)
        case .permissions:
            PermissionsView(model: model)
        }
    }

    private func subtitle(for screen: AutomationScreen) -> String {
        switch screen {
        case .pause:
            switch model.pauseState {
            case .loading: return "Loading…"
            case .failed(let message): return message
            case .loaded(let paused): return paused ? "Paused" : "Running"
            }
        case .activity:
            switch model.activityState {
            case .loading: return "Loading…"
            case .failed(let message): return message
            case .loaded(let entries): return "\(entries.count) recent actions"
            }
        case .budget:
            switch model.budgetState {
            case .loading: return "Loading…"
            case .failed(let message): return message
            case .loaded(let budget): return "\(budget.usedToday) used in the last 24 hours"
            }
        case .routines:
            switch model.routinesState {
            case .loading: return "Loading…"
            case .failed(let message): return message
            case .loaded(let rows): return "\(rows.count) routines"
            }
        case .briefings:
            switch model.briefingsState {
            case .loading: return "Loading…"
            case .failed(let message): return message
            case .loaded(let settings): return briefingsSummary(settings)
            }
        case .scanner:
            switch model.scannerState {
            case .loading: return "Loading…"
            case .failed(let message): return message
            case .loaded(let settings):
                return settings.enabled ? "Every \(settings.intervalMin) minutes" : "Off"
            }
        case .checkins:
            switch model.checkinsState {
            case .loading: return "Loading…"
            case .failed(let message): return message
            case .loaded(let checkins):
                return checkins.enabled ? checkins.times.joined(separator: ", ") : "Off"
            }
        case .notificationHours:
            switch model.hoursState {
            case .loading: return "Loading…"
            case .failed(let message): return message
            case .loaded(let hours): return "\(hours.workStart)–\(hours.workEnd) \(hours.timezone)"
            }
        case .permissions:
            switch model.permissionsState {
            case .loading: return "Loading…"
            case .failed(let message): return message
            case .loaded(let rules): return "\(rules.count) rules"
            }
        }
    }

    private func briefingsSummary(_ settings: AutomationBriefingSettings) -> String {
        var on: [String] = []
        if settings.morningEnabled { on.append("Morning") }
        if settings.eveningEnabled { on.append("Evening") }
        if settings.weeklyEnabled { on.append("Weekly") }
        if settings.prepEnabled { on.append("Meeting prep") }
        if settings.conflictsEnabled { on.append("Conflicts") }
        if settings.followupEnabled { on.append("Follow-up") }
        return on.isEmpty ? "None on" : on.joined(separator: ", ")
    }
}

/// The subscreens of the Automation screen. `Hashable` so the shell can push one through
/// `navigationDestination(for:)`.
enum AutomationScreen: String, Hashable, CaseIterable {
    case pause
    case activity
    case budget
    case routines
    case briefings
    case scanner
    case checkins
    case notificationHours
    case permissions
}

/// One subscreen's row in the Automation list.
struct AutomationNavigationRow: View {
    let title: String
    let subtitle: String
    let screen: AutomationScreen

    var body: some View {
        NavigationLink(value: screen) {
            VStack(alignment: .leading, spacing: Spacing.xs) {
                Text(title)
                    .font(.body)
                    .foregroundStyle(Theme.textPrimary)
                Text(subtitle)
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            }
            .padding(.vertical, Spacing.xs)
        }
    }
}

#Preview {
    NavigationStack {
        AutomationRootView()
    }
    .environment(AppSession())
}
