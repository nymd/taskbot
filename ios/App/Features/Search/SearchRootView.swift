import SwiftUI

/// Placeholder for the Search feature.
struct SearchRootView: View {
    @Environment(AppSession.self) private var session

    var body: some View {
        Text("Coming soon")
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.background)
            .navigationTitle("Search")
    }
}

#Preview {
    SearchRootView()
        .environment(AppSession())
}