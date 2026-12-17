import SwiftUI
import GrokbotKit

@main
struct GrokbotApp: App {
    /// `AppSession.init` has no side effects; `RootView` calls `session.start()` once from its
    /// `.task`, so re-evaluating this view cannot create a second session.
    @State private var session = AppSession()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(session)
                .preferredColorScheme(nil)
        }
    }
}
