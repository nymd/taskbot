import Foundation
import Observation
import TaskbotKit

/// Loads and sorts the Chats tab's two lists: bots and channels.
@MainActor
@Observable
final class ChatsModel {
    private(set) var bots: [Bot] = []
    private(set) var channels: [Channel] = []
    private(set) var live: [LiveState] = []
    var error: String?
    var onUnauthorized: (@MainActor () -> Void)?

    private var isLoading = false
    private var reloadPending = false

    /// True when the bot id is a channel thread, whose list row changes with activity.
    func isChannelThread(_ botId: String) -> Bool {
        channels.contains { $0.thread.id == botId }
    }

    /// Bots pinned first, then by most recent activity.
    var sortedBots: [Bot] {
        bots.sorted { lhs, rhs in
            if lhs.pinned != rhs.pinned { return lhs.pinned }
            return lhs.lastActivityAt > rhs.lastActivityAt
        }
    }

    /// Channels by their thread's most recent activity.
    var sortedChannels: [Channel] {
        channels.sorted { $0.thread.lastActivityAt > $1.thread.lastActivityAt }
    }

    /// The live state for a bot, from the `/bots` response or a `live` event.
    func liveState(for botId: String) -> LiveState? {
        live.first { $0.botId == botId }
    }

    func reload(client: TaskbotClient) async {
        guard !isLoading else {
            // Coalesce: keep one reload in flight and remember that another is wanted.
            reloadPending = true
            return
        }
        isLoading = true
        defer { isLoading = false }
        repeat {
            reloadPending = false
            do {
                let response = try await client.bots()
                bots = response.bots
                live = response.live
                // A failed channel fetch keeps the previous list; only a full success clears
                // the error.
                channels = try await client.channels()
                error = nil
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
                self.error = ChatErrorText.describe(error)
                handleUnauthorizedIfNeeded(error)
            }
        } while reloadPending
    }

    /// Hands a `TaskbotError.unauthorized` to the session; every other error is shown as-is.
    func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }

    /// Merges one bot into the list, keeping the sort inputs intact.
    func apply(_ bot: Bot) {
        if let index = bots.firstIndex(where: { $0.id == bot.id }) {
            bots[index] = bot
        } else {
            bots.append(bot)
        }
    }

    /// Replaces the whole channel list, keeping `id` matches.
    func apply(_ updated: [Channel]) {
        channels = updated
    }

    /// Applies a `live` event.
    func apply(_ state: LiveState) {
        if let index = live.firstIndex(where: { $0.botId == state.botId }) {
            live[index] = state
        } else if state.isRunning || state.activity != nil || state.awaiting != nil {
            live.append(state)
        } else {
            live.removeAll { $0.botId == state.botId }
        }
    }
}

/// Maps a thrown error to a sentence for the UI, without knowing about the session.
enum ChatErrorText {
    static func describe(_ error: Error) -> String {
        if let error = error as? TaskbotError {
            switch error {
            case .unauthorized: return "Session expired."
            case .conflict(let message): return message
            case .transport(let message): return message
            case .server(_, let message): return message
            case .notFound: return "Not found."
            case .decoding(let message): return message
            }
        }
        return "Something went wrong."
    }
}

extension ChatsModel {
    @MainActor static func previewStub() -> ChatsModel {
        ChatsModel()
    }
}
