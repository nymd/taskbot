import SwiftUI

/// Placeholder for the Memory feature.
struct MemoryRootView: View {
    @Environment(AppSession.self) private var session

    var body: some View {
        Text("Coming soon")
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.background)
            .navigationTitle("Memory")
    }
}

#Preview {
    MemoryRootView()
        .environment(AppSession())
}