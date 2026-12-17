import SwiftUI

/// Placeholder for the Objectives feature.
struct ObjectivesRootView: View {
    @Environment(AppSession.self) private var session

    var body: some View {
        Text("Coming soon")
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.background)
            .navigationTitle("Objectives")
    }
}

#Preview {
    ObjectivesRootView()
        .environment(AppSession())
}