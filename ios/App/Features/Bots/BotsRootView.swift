import SwiftUI

/// The Bots screen: the bot list, with the settings detail pushed through `navigationDestination`.
/// The More tab wraps this in a `NavigationStack`, so no stack is added here.
struct BotsRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = BotsModel()

    var body: some View {
        BotsListView(model: model)
            .navigationDestination(for: String.self) { botID in
                BotSettingsView(botID: botID, model: model)
            }
            .task {
                await connect()
            }
            .task(id: session.isSignedIn) {
                guard session.isSignedIn else { return }
                await listenToEvents()
            }
            .onChange(of: session.isSignedIn) { _, signedIn in
                if signedIn {
                    Task { await connect() }
                } else {
                    model.setClient(nil)
                }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active, session.isSignedIn {
                    Task { await connect() }
                }
            }
            .onAppear {
                model.onUnauthorized = { session.handleUnauthorized() }
            }
    }

    private func connect() async {
        guard case .signedIn(let client) = session.state else { return }
        model.setClient(client)
        await model.reload()
    }

    /// Reloads the list whenever the server announces a roster change or a bot update, like the
    /// Chats screen, so a web-side promotion or a new bot shows up without a manual refresh.
    private func listenToEvents() async {
        for await event in session.events() {
            switch event {
            case .roster, .bot, .hello:
                await connect()
            default:
                break
            }
        }
    }
}

#Preview {
    NavigationStack {
        BotsRootView()
    }
    .environment(AppSession())
}
