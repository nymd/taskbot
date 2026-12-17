import SwiftUI
import TaskbotKit

/// The daily cap on background turns. The field keeps the typed text and only a whole number in
/// 0..10000 is ever sent, so an empty or non-numeric value cannot reach the server; 0 stops
/// background work entirely.
struct BudgetView: View {
    @Environment(AppSession.self) private var session
    let model: AutomationModel

    @State private var perDayText = ""
    @State private var didSeed = false
    @State private var lastSeededText = ""

    var body: some View {
        List {
            Section {
                AutomationRow(
                    title: "Background turns per day",
                    subtitle: budgetSubtitle,
                    enabled: isReady
                ) {
                    AutomationNumberField(
                        title: "",
                        placeholder: "0–10000",
                        text: numberBinding,
                        enabled: isReady,
                        initialValue: model.budget?.perDay
                    ) { value in
                        Task { await model.setBudget(perDay: value) }
                    }
                }
            }
            if let error = model.actionError(for: .budget) {
                AutomationFooterText(text: error, tone: .danger)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Background budget")
        .refreshable {
            await model.reload()
        }
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            model.clearActionError(for: .budget)
            seed()
        }
        .onChange(of: model.budget?.perDay) { _, _ in
            seed()
        }
    }

    private var isReady: Bool {
        if case .loaded = model.budgetState { return true }
        return false
    }

    private var budgetSubtitle: String {
        switch model.budgetState {
        case .loading: return "Loading…"
        case .failed(let message): return message
        case .loaded(let budget):
            return "\(budget.usedToday) used in the last 24 hours. Between 0 and 10000; 0 stops background turns entirely."
        }
    }

    /// Seeded from the loaded value, never from what the user typed; a new server value reseeds
    /// the field unless the text differs from the last loaded value (the user is editing).
    private func seed() {
        guard let budget = model.budget else { return }
        let seeded = String(budget.perDay)
        if !didSeed || perDayText == lastSeededText || perDayText == seeded {
            didSeed = true
            lastSeededText = seeded
            perDayText = seeded
        }
    }

    /// The typed text; the server only ever sees the value the Save button hands over.
    private var numberBinding: Binding<String> {
        Binding(
            get: { perDayText },
            set: { newValue in
                perDayText = newValue
            }
        )
    }
}

#Preview {
    NavigationStack {
        BudgetView(model: AutomationModel())
    }
    .environment(AppSession())
}
