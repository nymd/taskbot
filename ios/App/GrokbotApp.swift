import SwiftUI
import GrokbotKit

@main
struct GrokbotApp: App {
    @State private var session = AppSession()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(session)
                .preferredColorScheme(nil)
        }
    }
}
