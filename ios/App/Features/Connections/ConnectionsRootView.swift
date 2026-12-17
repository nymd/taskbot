import SwiftUI

/// Placeholder for the Connections feature.
struct ConnectionsRootView: View {
    @Environment(AppSession.self) private var session

    var body: some View {
        Text("Coming soon")
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.background)
            .navigationTitle("Connections")
    }
}

#Preview {
    ConnectionsRootView()
        .environment(AppSession())
}