import SwiftUI
import TaskbotKit

/// The Chats tab root: owns the list model, reloads it on lifecycle and server events, and
/// routes question deep links. The shell owns the NavigationStack.
struct ChatsRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = ChatsModel()
    @State private var opened: ChatTarget?
    @State private var showsUnopenedQuestion = false

    var body: some View {
        ChatListView(model: model, opened: $opened)
            .navigationDestination(item: $opened) { target in
                ChatView(target: target, model: model)
                    .id(target.id)
            }
            .alert("Question not found", isPresented: $showsUnopenedQuestion) {
                Button("OK", role: .cancel) {}
            } message: {
                Text("This question could not be opened.")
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
        // A question link kept after a failed lookup is retried on every reload.
        if opened == nil, let link = session.pendingLink, link.kind == .question {
            await handle(link: link)
        }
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

    /// Opens the chat a question link names. `/bots` can omit the bot (a task's hidden
    /// thread), so when no bot or channel matches, the link's bot is looked for among the
    /// tasks' threads and the Tasks tab opens that task instead. A network failure keeps
    /// the link for the next reload; a 401 signs out; with nothing matching, an alert says
    /// the question could not be opened.
    private func handle(link: PushLink) async {
        guard case .signedIn(let client) = session.state else { return }
        do {
            let bots = try await client.bots()
            if let bot = bots.bots.first(where: { $0.id == link.id }) {
                opened = ChatTarget(botId: bot.id, channelId: nil)
                session.pendingLink = nil
                return
            }
        } catch {
            handleLinkError(error)
            return
        }
        do {
            let channels = try await client.channels()
            if let channel = channels.first(where: { $0.thread.id == link.id }) {
                opened = ChatTarget(botId: channel.thread.id, channelId: channel.id)
                session.pendingLink = nil
                return
            }
        } catch {
            handleLinkError(error)
            return
        }
        do {
            let tasks = try await client.tasks()
            if let task = tasks.first(where: { $0.threadBotId == link.id }) {
                session.pendingLink = PushLink(kind: .task, id: task.id)
                session.selectedTab = .tasks
                return
            }
        } catch {
            handleLinkError(error)
            return
        }
        showsUnopenedQuestion = true
        session.pendingLink = nil
    }

    /// Cancellation is silent, 401 signs out, and anything else keeps the pending link so
    /// the next reload retries it.
    private func handleLinkError(_ error: Error) {
        if error is CancellationError || Task.isCancelled { return }
        if case TaskbotError.unauthorized = error {
            session.handleUnauthorized()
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