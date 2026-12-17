import SwiftUI
import TaskbotKit

/// The briefing schedule. Every control writes the field it changes and nothing else: the server
/// keeps the rest of the settings, so one PUT per change is all that goes out.
struct BriefingsView: View {
    @Environment(AppSession.self) private var session
    let model: AutomationModel

    @State private var prepLeadText = ""
    @State private var didSeed = false
    @State private var lastSeededText = ""

    var body: some View {
        List {
            switch model.briefingsState {
            case .loading:
                Text("Loading…")
                    .foregroundStyle(Theme.textSecondary)
            case .failed(let message):
                AutomationFooterText(text: message, tone: .danger)
            case .loaded(let settings):
                Section("Daily") {
                    AutomationRow(title: "Morning briefing", subtitle: settings.morningTime, enabled: isReady) {
                        Toggle("", isOn: morningBinding)
                            .labelsHidden()
                            .disabled(!isReady)
                    }
                    AutomationTimeField(
                        title: "Morning time",
                        time: settings.morningTime,
                        enabled: isReady
                    ) { picked in
                        model.commitTimeLater(key: "morningTime", value: picked, ready: isReady, screen: .briefings) { value in
                            await model.updateBriefings(morningTime: value)
                        }
                    }
                    AutomationRow(title: "End-of-day summary", subtitle: settings.eveningTime, enabled: isReady) {
                        Toggle("", isOn: eveningBinding)
                            .labelsHidden()
                            .disabled(!isReady)
                    }
                    AutomationTimeField(
                        title: "Evening time",
                        time: settings.eveningTime,
                        enabled: isReady
                    ) { picked in
                        model.commitTimeLater(key: "eveningTime", value: picked, ready: isReady, screen: .briefings) { value in
                            await model.updateBriefings(eveningTime: value)
                        }
                    }
                }
                Section("Weekly") {
                    AutomationRow(title: "Weekly review", subtitle: weekdayLabel(settings.weeklyDay), enabled: isReady) {
                        Toggle("", isOn: weeklyBinding)
                            .labelsHidden()
                            .disabled(!isReady)
                    }
                    AutomationRow(title: "Weekday", subtitle: nil, enabled: isReady) {
                        Picker("Weekday", selection: weekdayBinding) {
                            ForEach(Array(AutomationShared.weekdays.enumerated()), id: \.offset) { index, name in
                                Text(name).tag(index)
                            }
                        }
                        .labelsHidden()
                        .pickerStyle(.menu)
                        .disabled(!isReady)
                    }
                    AutomationTimeField(
                        title: "Weekly time",
                        time: settings.weeklyTime,
                        enabled: isReady
                    ) { picked in
                        model.commitTimeLater(key: "weeklyTime", value: picked, ready: isReady, screen: .briefings) { value in
                            await model.updateBriefings(weeklyTime: value)
                        }
                    }
                }
                Section("Other briefings") {
                    AutomationRow(
                        title: "Meeting prep",
                        subtitle: "Minutes before, 5 to 240.",
                        enabled: isReady
                    ) {
                        Toggle("", isOn: prepBinding)
                            .labelsHidden()
                            .disabled(!isReady)
                    }
                    AutomationRow(title: "Watch for calendar conflicts", subtitle: nil, enabled: isReady) {
                        Toggle("", isOn: conflictsBinding)
                            .labelsHidden()
                            .disabled(!isReady)
                    }
                    AutomationRow(
                        title: "Meeting prep lead time",
                        subtitle: "Minutes before the meeting, 5 to 240.",
                        enabled: isReady
                    ) {
                        AutomationNumberField(
                            title: "",
                            placeholder: "5–240",
                            text: prepLeadTextBinding,
                            enabled: isReady,
                            initialValue: model.briefings?.prepLeadMin
                        ) { value in
                            Task { await model.updateBriefings(prepLeadMin: value) }
                        }
                    }
                    AutomationRow(title: "Follow up after recorded meetings", subtitle: nil, enabled: isReady) {
                        Toggle("", isOn: followupBinding)
                            .labelsHidden()
                            .disabled(!isReady)
                    }
                }
                Section("Timezone") {
                    VStack(alignment: .leading, spacing: Spacing.s) {
                        Text(settings.timezone)
                            .font(.subheadline)
                            .foregroundStyle(Theme.textPrimary)
                        AutomationTimezoneButton(enabled: isReady) {
                            Task { await model.useDeviceTimezoneForBriefings() }
                        }
                    }
                    .padding(.vertical, Spacing.xs)
                }
            }
            if let error = model.actionError(for: .briefings) {
                AutomationFooterText(text: error, tone: .danger)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Briefings")
        .refreshable {
            await model.reload()
        }
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            model.clearActionError(for: .briefings)
            seed()
        }
        .onChange(of: model.briefings?.prepLeadMin) { _, _ in
            seed()
        }
    }

    private var isReady: Bool {
        if case .loaded = model.briefingsState { return true }
        return false
    }

    /// Seeded from the loaded value; a new server value reseeds the field unless the text
    /// differs from the last seeded value (the user is editing).
    private func seed() {
        guard let settings = model.briefings else { return }
        let seeded = String(settings.prepLeadMin)
        if !didSeed || prepLeadText == lastSeededText || prepLeadText == seeded {
            didSeed = true
            lastSeededText = seeded
            prepLeadText = seeded
        }
    }

    private func weekdayLabel(_ day: Int) -> String {
        guard (0..<AutomationShared.weekdays.count).contains(day) else { return "Day \(day)" }
        return AutomationShared.weekdays[day]
    }

    private var morningBinding: Binding<Bool> {
        Binding(
            get: { model.briefings?.morningEnabled ?? false },
            set: { newValue in
                Task { await model.updateBriefings(morningEnabled: newValue) }
            }
        )
    }

    private var eveningBinding: Binding<Bool> {
        Binding(
            get: { model.briefings?.eveningEnabled ?? false },
            set: { newValue in
                Task { await model.updateBriefings(eveningEnabled: newValue) }
            }
        )
    }

    private var weeklyBinding: Binding<Bool> {
        Binding(
            get: { model.briefings?.weeklyEnabled ?? false },
            set: { newValue in
                Task { await model.updateBriefings(weeklyEnabled: newValue) }
            }
        )
    }

    private var prepBinding: Binding<Bool> {
        Binding(
            get: { model.briefings?.prepEnabled ?? false },
            set: { newValue in
                Task { await model.updateBriefings(prepEnabled: newValue) }
            }
        )
    }

    private var conflictsBinding: Binding<Bool> {
        Binding(
            get: { model.briefings?.conflictsEnabled ?? false },
            set: { newValue in
                Task { await model.updateBriefings(conflictsEnabled: newValue) }
            }
        )
    }

    private var followupBinding: Binding<Bool> {
        Binding(
            get: { model.briefings?.followupEnabled ?? false },
            set: { newValue in
                Task { await model.updateBriefings(followupEnabled: newValue) }
            }
        )
    }

    private var weekdayBinding: Binding<Int> {
        Binding(
            get: { model.briefings?.weeklyDay ?? 0 },
            set: { newValue in
                Task { await model.updateBriefings(weeklyDay: newValue) }
            }
        )
    }

    private var prepLeadTextBinding: Binding<String> {
        Binding(
            get: { prepLeadText },
            set: { newValue in
                prepLeadText = newValue
            }
        )
    }
}

#Preview {
    NavigationStack {
        BriefingsView(model: AutomationModel())
    }
    .environment(AppSession())
}
