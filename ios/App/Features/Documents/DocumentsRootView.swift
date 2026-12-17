import SwiftUI

/// Placeholder for the Documents feature.
struct DocumentsRootView: View {
    @Environment(AppSession.self) private var session

    var body: some View {
        Text("Coming soon")
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.background)
            .navigationTitle("Documents")
    }
}

#Preview {
    DocumentsRootView()
        .environment(AppSession())
}