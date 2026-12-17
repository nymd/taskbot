import SwiftUI
import TaskbotKit

@main
struct TaskbotApp: App {
    /// `AppSession.init` has no side effects; `RootView` calls `session.start()` once from its
    /// `.task`, so re-evaluating this view cannot create a second session.
    @State private var session = AppSession()

    @UIApplicationDelegateAdaptor(PushController.self) private var pushController

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(session)
                .preferredColorScheme(nil)
                .task {
                    session.start()
                    pushController.session = session
                }
                // Shown on the pairing screen after a sign-out whose APNs revocation failed.
                .alert(
                    "Remove this phone",
                    isPresented: Binding(
                        get: { MainActor.assumeIsolated { session.removeDeviceNotice != nil } },
                        set: { if !$0 { Task { @MainActor in session.removeDeviceNotice = nil } } }
                    )
                ) {
                    Button("OK", role: .cancel) {}
                } message: {
                    Text(MainActor.assumeIsolated { session.removeDeviceNotice ?? "" })
                }
        }
    }
}
