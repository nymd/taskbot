import SwiftUI
import TaskbotKit

/// The check-in times: a toggle, the list of times and a "Check in now" button. The web has no UI
/// for this, so the phone offers the same three controls the server's routes accept.
struct CheckinsView: View {
    @Environment(AppSession.self) private var session
    let model: AutomationModel

    @State private var newTime = "09:00"

    var body: some View {
        List {
            switch model.checkinsState {
            case .loading:
                Text("Loading…")
                    .foregroundStyle(Theme.textSecondary)
            case .failed(let message):
                AutomationFooterText(text: message, tone: .danger)
            case .loaded(let checkins):
                Section {
                    AutomationRow(
                        title: "Check in with me",
                        subtitle: checkins.enabled
                            ? "Taskbot sends a message at each time below."
                            : "Taskbot stays quiet.",
                        enabled: isReady
                    ) {
                        Toggle("", isOn: enabledBinding)
                            .labelsHidden()
                            .disabled(!isReady)
                    }
                    AutomationRow(
                        title: "Check in now",
                        subtitle: checkinNowSubtitle,
                        enabled: isReady
                    ) {
                        Button("Check in now") {
                            Task { await model.checkInNow() }
                        }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.link)
                        .buttonStyle(.borderless)
                        .disabled(!isReady || model.isActing(.checkins))
                    }
                }
                Section("Times") {
                    if checkins.times.isEmpty {
                        Text("No times set.")
                            .font(.footnote)
                            .foregroundStyle(Theme.textSecondary)
                    } else {
                        ForEach(Array(checkins.times.enumerated()), id: \.offset) { index, time in
                            HStack {
                                Text(time)
                                    .font(.body)
                                    .foregroundStyle(Theme.textPrimary)
                                Spacer()
                                Button {
                                    remove(at: index)
                                } label: {
                                    Image(systemName: "trash")
                                        .font(.footnote)
                                        .foregroundStyle(Theme.danger)
                                }
                                .buttonStyle(.borderless)
                                .disabled(!isReady || model.isSavingTimes)
                                .accessibilityLabel("Remove \(time)")
                            }
                        }
                    }
                    HStack {
                        DatePicker("", selection: newTimeBinding, displayedComponents: .hourAndMinute)
                            .labelsHidden()
                            .datePickerStyle(.compact)
                            .disabled(!isReady)
                        Spacer()
                        Button("Add time") {
                            add()
                        }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.link)
                        .buttonStyle(.borderless)
                        .disabled(!isReady || model.isSavingTimes || checkins.times.count >= 6)
                    }
                }
                Section("Timezone") {
                    VStack(alignment: .leading, spacing: Spacing.s) {
                        Text(checkins.timezone)
                            .font(.subheadline)
                            .foregroundStyle(Theme.textPrimary)
                        if checkins.timezone == AutomationShared.placeholderTimezone {
                            Text("This is the server's placeholder zone, not a saved choice. Saving a time or the switch also switches it to \(AutomationShared.deviceTimezone).")
                                .font(.footnote)
                                .foregroundStyle(Theme.textSecondary)
                        }
                        AutomationTimezoneButton(enabled: isReady) {
                            Task { await model.useDeviceTimezoneForCheckins() }
                        }
                    }
                    .padding(.vertical, Spacing.xs)
                }
            }
            if let error = model.actionError(for: .checkins) {
                AutomationFooterText(text: error, tone: .danger)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Check-ins")
        .refreshable {
            await model.reload()
        }
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            model.clearActionError(for: .checkins)
        }
    }

    private var isReady: Bool {
        if case .loaded = model.checkinsState { return true }
        return false
    }

    private var checkinNowSubtitle: String {
        if let note = model.checkinNote {
            return note
        }
        return "Sends a message right away."
    }

    private var enabledBinding: Binding<Bool> {
        Binding(
            get: { model.checkins?.enabled ?? false },
            set: { newValue in
                Task { await model.setCheckinsEnabled(newValue) }
            }
        )
    }

    /// The picker's own date, turned into `HH:MM` when a time is added.
    private var newTimeBinding: Binding<Date> {
        Binding(
            get: {
                let components = AutomationShared.components(of: newTime) ?? (hour: 9, minute: 0)
                var dateComponents = DateComponents()
                dateComponents.hour = components.hour
                dateComponents.minute = components.minute
                return Calendar.current.date(from: dateComponents) ?? Date()
            },
            set: { newValue in
                let parts = Calendar.current.dateComponents([.hour, .minute], from: newValue)
                newTime = AutomationShared.timeString(hour: parts.hour ?? 0, minute: parts.minute ?? 0)
            }
        )
    }

    private func add() {
        guard let checkins = model.checkins else { return }
        guard checkins.times.count < 6 else { return }
        guard !checkins.times.contains(newTime) else { return }
        Task { await model.setCheckinTimes(checkins.times + [newTime]) }
    }

    private func remove(at index: Int) {
        guard let checkins = model.checkins else { return }
        var times = checkins.times
        guard times.indices.contains(index) else { return }
        times.remove(at: index)
        Task { await model.setCheckinTimes(times) }
    }
}

#Preview {
    NavigationStack {
        CheckinsView(model: AutomationModel())
    }
    .environment(AppSession())
}
