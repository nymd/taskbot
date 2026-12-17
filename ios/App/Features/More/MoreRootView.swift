import SwiftUI
import UserNotifications

/// Settings: the paired devices list, notification status, and sign out.
struct MoreRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var notificationStatus: UNAuthorizationStatus = .notDetermined
    @State private var isSigningOut = false

    var body: some View {
        List {
            Section("Devices") {
                Text("This iPhone is paired. Manage devices on the web.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Section {
                notificationsRow
            }
            Section {
                Button("Sign out", role: .destructive) {
                    isSigningOut = true
                    Task {
                        await session.signOutFromMore()
                        isSigningOut = false
                    }
                }
                .disabled(isSigningOut)
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("More")
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                refreshNotificationStatus()
            }
        }
        .onAppear {
            refreshNotificationStatus()
        }
    }

    @ViewBuilder
    private var notificationsRow: some View {
        if notificationStatus == .denied {
            HStack {
                Text("Notifications")
                Spacer()
                Text("Off")
                    .foregroundStyle(.secondary)
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                }
                .font(.subheadline)
            }
        } else if notificationStatus == .authorized || notificationStatus == .provisional || notificationStatus == .ephemeral {
            if let error = session.pushRegistrationError {
                HStack {
                    Text("Notifications")
                    Spacer()
                    Text("Unavailable: \(error)")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            } else {
                HStack {
                    Text("Notifications")
                    Spacer()
                    Text("On")
                        .foregroundStyle(.secondary)
                }
            }
        } else {
            HStack {
                Text("Notifications")
                Spacer()
                Text("Off")
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func refreshNotificationStatus() {
        UNUserNotificationCenter.current().getNotificationSettings { @Sendable settings in
            let status = settings.authorizationStatus
            Task { @MainActor in
                notificationStatus = status
            }
        }
    }
}

#Preview {
    MoreRootView()
        .environment(AppSession())
}
