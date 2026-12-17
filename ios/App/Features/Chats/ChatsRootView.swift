import SwiftUI
import TaskbotKit

/// The Chats tab root: owns the list model, reloads it on lifecycle and server events, and
/// routes question deep links. The shell owns the NavigationStack.
struct ChatsRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = ChatsModel()
    @State private var opened: ChatTarget?

    var body: some View {
        ChatListView(model: model, opened: $opened)
            .navigationDestination(item: $opened) { target in
                ChatView(target: target, model: model)
                    .id(target.id)
            }
            .task {
                model.onUnauthorized = { session.handleUnauthorized() }
                await reload()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active {
                    Task { await reload() }
                }
            }
            .task(id: session.isSignedIn) {
                await listenToEvents()
            }
            .onChange(of: session.pendingLink, initial: true) { _, link in
                guard let link, link.kind == .question else { return }
                Task { await handle(link: link) }
            }
    }

    private func reload() async {
        guard case .signedIn(let client) = session.state else { return }
        await model.reload(client: client)
    }

    private func listenToEvents() async {
        guard case .signedIn = session.state else { return }
        for await event in session.events() {
            switch event {
            case .roster, .bot, .hello:
                await reload()
            case .live(let state):
                model.apply(state)
            case .rows(let botId, _, _) where model.isChannelThread(botId):
                await reload()
            case .unknown(let type) where type == "channels":
                await reload()
            default:
                break
            }
        }
    }

    private func handle(link: PushLink) async {
        defer { session.pendingLink = nil }
        guard case .signedIn(let client) = session.state else { return }
        if let response = try? await client.bots(),
           let bot = response.bots.first(where: { $0.id == link.id }) {
            opened = ChatTarget(botId: bot.id, channelId: nil)
            return
        }
        if let channels = try? await client.channels(),
           let channel = channels.first(where: { $0.thread.id == link.id }) {
            opened = ChatTarget(botId: channel.thread.id, channelId: channel.id)
        }
    }
}

/// What a chat row opens: a bot's own chat, or a channel's thread.
struct ChatTarget: Hashable, Identifiable {
    let botId: String
    let channelId: String?

    var id: String {
        if let channelId {
            return "channel:\(channelId)"
        }
        return "bot:\(botId)"
    }
}

#Preview {
    NavigationStack {
        ChatsRootView()
    }
    .environment(AppSession())
}