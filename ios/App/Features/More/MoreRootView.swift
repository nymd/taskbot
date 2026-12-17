import SwiftUI

/// Settings: the paired devices list and sign out, for now.
struct MoreRootView: View {
    @Environment(AppSession.self) private var session

    var body: some View {
        List {
            Section("Devices") {
                Text("This iPhone is paired. Manage devices on the web.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Section {
                Button("Sign out", role: .destructive) {
                    session.signOut()
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("More")
    }
}

#Preview {
    MoreRootView()
        .environment(AppSession())
}
