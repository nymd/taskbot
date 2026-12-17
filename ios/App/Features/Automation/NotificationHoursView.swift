import SwiftUI
import TaskbotKit

/// When urgent pushes are sent. With no saved row there is no restriction although the GET shows
/// 09:00–18:00 UTC, so the hours and the timezone are saved only after an edit.
struct NotificationHoursView: View {
    @Environment(AppSession.self) private var session
    let model: AutomationModel

    var body: some View {
        List {
            switch model.hoursState {
            case .loading:
                Text("Loading…")
                    .foregroundStyle(Theme.textSecondary)
            case .failed(let message):
                AutomationFooterText(text: message, tone: .danger)
            case .loaded(let hours):
                Section {
                    Text("Outside these hours, urgent items wait until your working window opens. Editing a time or the timezone is what saves a window; until then nothing is restricted.")
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                        .padding(.vertical, Spacing.xs)
                }
                Section("Working hours") {
                    AutomationTimeField(
                        title: "Start",
                        time: hours.workStart,
                        enabled: isReady
                    ) { picked in
                        model.commitTimeLater(key: "workStart", value: picked, ready: isReady, screen: .notificationHours) { value in
                            await model.setNotificationHours(workStart: value)
                        }
                    }
                    AutomationTimeField(
                        title: "End",
                        time: hours.workEnd,
                        enabled: isReady
                    ) { picked in
                        model.commitTimeLater(key: "workEnd", value: picked, ready: isReady, screen: .notificationHours) { value in
                            await model.setNotificationHours(workEnd: value)
                        }
                    }
                }
                Section("Timezone") {
                    VStack(alignment: .leading, spacing: Spacing.s) {
                        Text(hours.timezone)
                            .font(.subheadline)
                            .foregroundStyle(Theme.textPrimary)
                        if hours.timezone == AutomationShared.placeholderTimezone {
                            Text("This is the server's placeholder zone, not a saved choice. Saving a time also switches it to \(AutomationShared.deviceTimezone).")
                                .font(.footnote)
                                .foregroundStyle(Theme.textSecondary)
                        }
                        AutomationTimezoneButton(enabled: isReady) {
                            Task { await model.useDeviceTimezoneForNotificationHours() }
                        }
                    }
                    .padding(.vertical, Spacing.xs)
                }
            }
            if let error = model.actionError(for: .notificationHours) {
                AutomationFooterText(text: error, tone: .danger)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Notification hours")
        .refreshable {
            await model.reload()
        }
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            model.clearActionError(for: .notificationHours)
        }
    }

    private var isReady: Bool {
        if case .loaded = model.hoursState { return true }
        return false
    }
}

#Preview {
    NavigationStack {
        NotificationHoursView(model: AutomationModel())
    }
    .environment(AppSession())
}
