import SwiftUI

/// Placeholder for the Meetings feature.
struct MeetingsRootView: View {
    @Environment(AppSession.self) private var session

    var body: some View {
        Text("Coming soon")
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.background)
            .navigationTitle("Meetings")
    }
}

#Preview {
    MeetingsRootView()
        .environment(AppSession())
}