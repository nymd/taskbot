import SwiftUI

/// Placeholder for the Bots feature.
struct BotsRootView: View {
    @Environment(AppSession.self) private var session

    var body: some View {
        Text("Coming soon")
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.background)
            .navigationTitle("Bots")
    }
}

#Preview {
    BotsRootView()
        .environment(AppSession())
}