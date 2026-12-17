import SwiftUI
import TaskbotKit

/// The email and Drive scan: off until the user turns it on, so loading it sends no PUT. The
/// switch and the interval each send only the field the user changed.
struct ScannerView: View {
    @Environment(AppSession.self) private var session
    let model: AutomationModel

    @State private var intervalText = ""
    @State private var didSeed = false
    @State private var lastSeededText = ""

    var body: some View {
        List {
            Section {
                AutomationRow(
                    title: "Scan on a schedule",
                    subtitle: "Taskbot looks across your email and Drive for what it finds under “Needs you”.",
                    enabled: isReady
                ) {
                    Toggle("", isOn: enabledBinding)
                        .labelsHidden()
                        .disabled(!isReady)
                }
                AutomationRow(
                    title: "Interval (minutes)",
                    subtitle: "Between 15 and 1440.",
                    enabled: isReady
                ) {
                    AutomationNumberField(
                        title: "",
                        placeholder: "15–1440",
                        text: intervalBinding,
                        enabled: isReady,
                        initialValue: model.scanner?.intervalMin
                    ) { value in
                        Task { await model.setScannerInterval(intervalMin: value) }
                    }
                }
            }
            Section {
                AutomationRow(
                    title: "Scan now",
                    subtitle: scanSubtitle,
                    enabled: isReady
                ) {
                    Button("Scan now") {
                        Task { await model.scanNow() }
                    }
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.link)
                    .buttonStyle(.borderless)
                    .disabled(!isReady || model.isActing(.scanner))
                }
            }
            if let error = model.actionError(for: .scanner) {
                AutomationFooterText(text: error, tone: .danger)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Email and Drive scan")
        .refreshable {
            await model.reload()
        }
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            model.clearActionError(for: .scanner)
            seed()
        }
        .onChange(of: model.scanner?.intervalMin) { _, _ in
            seed()
        }
    }

    private var isReady: Bool {
        if case .loaded = model.scannerState { return true }
        return false
    }

    private var scanSubtitle: String {
        if let note = model.scanNote {
            return note
        }
        switch model.scannerState {
        case .loading: return "Loading…"
        case .failed(let message): return message
        case .loaded: return "Runs on its own schedule."
        }
    }

    /// Seeded from the loaded value, never from what the user typed; a new server value reseeds
    /// the field unless the text differs from the last seeded value (the user is editing).
    private func seed() {
        guard let settings = model.scanner else { return }
        let seeded = String(settings.intervalMin)
        if !didSeed || intervalText == lastSeededText || intervalText == seeded {
            didSeed = true
            lastSeededText = seeded
            intervalText = seeded
        }
    }

    /// The switch writes: `set` sends `PUT /api/scanner` with `enabled` only.
    private var enabledBinding: Binding<Bool> {
        Binding(
            get: { model.scanner?.enabled ?? false },
            set: { newValue in
                Task { await model.setScannerEnabled(newValue) }
            }
        )
    }

    /// The typed text; only the Save button's value reaches the server.
    private var intervalBinding: Binding<String> {
        Binding(
            get: { intervalText },
            set: { newValue in
                intervalText = newValue
            }
        )
    }
}

#Preview {
    NavigationStack {
        ScannerView(model: AutomationModel())
    }
    .environment(AppSession())
}
