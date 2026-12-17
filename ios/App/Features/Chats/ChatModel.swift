import Foundation
import Observation
import TaskbotKit

/// Loads and live-updates one conversation: a bot's chat or a channel's thread.
@MainActor
@Observable
final class ChatModel {
    let botId: String
    /// The channel this chat belongs to, when it is one. Updated from `channelGreeting`
    /// answers and from channel reloads, so the greeting card never reads a stale copy.
    var channel: Channel?

    private(set) var rows: [Row] = []
    private(set) var live: LiveState?
    var error: String?
    var onUnauthorized: (@MainActor () -> Void)?
    private(set) var isLoading = false

    /// Whether the chat is on screen; read marks only fire while it is.
    var isVisible = false
    /// Whether the app's scene is active; read marks never fire in the background.
    var isSceneActive = false

    private var generation: Int?
    private var lastReadSeq: Int?

    init(botId: String, channel: Channel? = nil) {
        self.botId = botId
        self.channel = channel
    }

    /// Rows sorted by seq, deduplicated so a newer `updatedSeq` replaces an older rewrite.
    /// `.unknown` message roles are skipped entirely.
    var visibleRows: [Row] {
        var bySeq: [Int: Row] = [:]
        for row in rows where row.botId == botId {
            if case .message(let body) = row.body, body.role == .unknown { continue }
            if let existing = bySeq[row.seq], existing.updatedSeq > row.updatedSeq { continue }
            bySeq[row.seq] = row
        }
        return bySeq.values.sorted { $0.seq < $1.seq }
    }

    var isRunning: Bool {
        live?.isRunning ?? false
    }

    var statusLabel: String? {
        guard let live else { return nil }
        if let awaiting = live.awaiting {
            return awaiting.reason
        }
        switch live.activity?.kind {
        case .thinking: return "Thinking…"
        case .working: return "Working…"
        case .some: return "Working…"
        case .none: return live.isRunning ? "Working…" : nil
        }
    }

    /// Seeds the live state when the chat opens, from the list data, so status shows
    /// before the first `live` event arrives.
    func seed(live: LiveState?) {
        self.live = live
    }

    func load(client: TaskbotClient) async {
        guard !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            let response = try await client.rows(botId: botId)
            generation = response.generation
            rows = response.rows
            error = nil
            await markReadIfNeeded(client: client)
        } catch is CancellationError {
            return
        } catch let error as TaskbotError {
            if Task.isCancelled { return }
            if case .unauthorized = error {
                self.error = "Session expired."
                onUnauthorized?()
            } else {
                self.error = ChatErrorText.describe(error)
            }
        } catch {
            if Task.isCancelled { return }
            self.error = "Could not load the conversation."
        }
    }

    /// Hands a `TaskbotError.unauthorized` to the session; every other error is shown as-is.
    func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }

    /// Reloads after a `cleared` or `switched` event: drop the rows, then fetch again.
    func reset(client: TaskbotClient) async {
        rows = []
        generation = nil
        await load(client: client)
    }

    /// Applies a `rows` event for this bot, honouring generation boundaries.
    func apply(_ event: ServerEvent, client: TaskbotClient) async {
        switch event {
        case .rows(let eventBotId, let eventGeneration, let eventRows):
            guard eventBotId == botId else { return }
            if let current = generation {
                if eventGeneration < current { return }
                if eventGeneration > current {
                    rows = []
                    generation = eventGeneration
                }
            } else {
                generation = eventGeneration
            }
            merge(eventRows)
            await markReadIfNeeded(client: client)
        case .cleared(let clearedBotId, _) where clearedBotId == botId:
            await reset(client: client)
        case .switched(let switchedBotId, _) where switchedBotId == botId:
            await reset(client: client)
        case .live(let state) where state.botId == botId:
            live = state
            if !state.isRunning {
                await markReadIfNeeded(client: client)
            }
        case .hello:
            await load(client: client)
        default:
            break
        }
    }

    private func merge(_ incoming: [Row]) {
        var bySeq: [Int: Row] = [:]
        for row in rows where row.botId == botId {
            bySeq[row.seq] = row
        }
        for row in incoming {
            if let existing = bySeq[row.seq], existing.updatedSeq > row.updatedSeq { continue }
            bySeq[row.seq] = row
        }
        rows = Array(bySeq.values).sorted { $0.seq < $1.seq }
    }

    /// Marks the conversation read when a new seq arrives or streaming ends, but only while
    /// the scene is active and the chat is on screen. `lastReadSeq` advances only after the
    /// server accepts the mark, so a failure retries on the next event.
    private func markReadIfNeeded(client: TaskbotClient) async {
        guard isVisible, isSceneActive else { return }
        let maxSeq = rows.map(\.seq).max()
        let streaming = visibleRows.contains { row in
            if case .message(let body) = row.body { return body.streaming == true }
            return false
        }
        guard !streaming else { return }
        if let maxSeq, maxSeq != lastReadSeq {
            do {
                try await client.markRead(botId: botId)
                lastReadSeq = maxSeq
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
            }
        }
    }

    func send(client: TaskbotClient, text: String) async throws {
        _ = try await client.sendMessage(botId: botId, text: text)
    }

    func interrupt(client: TaskbotClient) async {
        do {
            try await client.interrupt(botId: botId)
            live = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            self.error = ChatErrorText.describe(error)
            handleUnauthorizedIfNeeded(error)
        }
    }

    func answer(client: TaskbotClient, seq: Int, answer: String) async throws {
        try await client.answerQuestion(botId: botId, seq: seq, answer: answer)
    }

    func dismiss(client: TaskbotClient, seq: Int) async {
        do {
            try await client.dismissCard(botId: botId, seq: seq)
            await load(client: client)
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            self.error = ChatErrorText.describe(error)
            handleUnauthorizedIfNeeded(error)
        }
    }
}
