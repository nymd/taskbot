import SwiftUI
import TaskbotKit

/// The pause switch: taskbot's own work — check-ins, scans and objective work — on or off.
/// The switch is disabled until the load has succeeded, and its `set` makes the call.
struct PauseView: View {
    @Environment(AppSession.self) private var session
    let model: AutomationModel

    var body: some View {
        List {
            Section {
                AutomationRow(
                    title: "Pause everything taskbot does on its own",
                    subtitle: subtitle,
                    enabled: isReady
                ) {
                    Toggle("", isOn: pausedBinding)
                        .labelsHidden()
                        .disabled(!isReady)
                }
            }
            if let error = model.actionError(for: .pause) {
                AutomationFooterText(text: error, tone: .danger)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Pause")
        .refreshable {
            await model.reload()
        }
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            model.clearActionError(for: .pause)
        }
    }

    private var isReady: Bool {
        if case .loaded = model.pauseState { return true }
        return false
    }

    private var subtitle: String {
        switch model.pauseState {
        case .loading: return "Loading…"
        case .failed(let message): return message
        case .loaded(let paused):
            return paused
                ? "Check-ins, scans and objective work are paused. Your routines keep running."
                : "Taskbot may check in, scan and work on objectives by itself, and asks before changing anything."
        }
    }

    /// Writing control: `set` sends the PUT and the loaded value comes back from the server.
    private var pausedBinding: Binding<Bool> {
        Binding(
            get: { model.isPaused ?? false },
            set: { newValue in
                Task { await model.setPaused(newValue) }
            }
        )
    }
}

#Preview {
    NavigationStack {
        PauseView(model: AutomationModel())
    }
    .environment(AppSession())
}
