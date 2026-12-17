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
        }
    }
}
