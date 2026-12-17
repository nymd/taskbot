import SwiftUI
import TaskbotKit

/// The Chats tab root: owns the list model, reloads it on lifecycle and server events, and
/// routes question deep links. The shell owns the NavigationStack.
struct ChatsRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = ChatsModel()
    @State private var path: [ChatDestination] = []

    var body: some View {
        ChatListView(model: model, path: $path)
            .navigationDestination(for: ChatDestination.self) { destination in
                ChatView(destination: destination, model: model)
            }
            .task {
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
        guard case .signedIn(let client) = session.state else { return }
        for await event in session.events() {
            switch event {
            case .roster, .bot:
                await model.reload(client: client)
            case .unknown(let type) where type == "channels":
                await model.reload(client: client)
            default:
                break
            }
        }
    }

    private func handle(link: PushLink) async {
        defer { session.pendingLink = nil }
        guard case .signedIn(let client) = session.state else { return }
        if let response = try? await client.bots(),
           response.bots.contains(where: { $0.id == link.id }) {
            path.append(.bot(link.id))
            return
        }
        if let channels = try? await client.channels(),
           let channel = channels.first(where: { $0.thread.id == link.id }) {
            path.append(.channel(channel.id))
        }
    }
}

/// Where the list pushes to. Channels route by channel id; the screen resolves the thread.
enum ChatDestination: Hashable {
    case bot(String)
    case channel(String)
}

#Preview {
    NavigationStack {
        ChatsRootView()
    }
    .environment(AppSession())
}
