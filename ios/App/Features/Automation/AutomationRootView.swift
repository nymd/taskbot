import SwiftUI

/// Placeholder for the Automation feature.
struct AutomationRootView: View {
    @Environment(AppSession.self) private var session

    var body: some View {
        Text("Coming soon")
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.background)
            .navigationTitle("Automation")
    }
}

#Preview {
    AutomationRootView()
        .environment(AppSession())
}