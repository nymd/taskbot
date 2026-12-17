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
    private(set) var generation: Int?
    /// True while an older page of the conversation may still exist.
    private(set) var hasEarlier = false
    private(set) var isLoadingEarlier = false
    var error: String?
    var onUnauthorized: (@MainActor () -> Void)?
    /// Called when a reset dropped the rows, so the view clears its per-row state with them.
    var onReset: (@MainActor () -> Void)?
    private(set) var isLoading = false

    /// Whether the chat is on screen; read marks only fire while it is.
    var isVisible = false
    /// Whether the app's scene is active; read marks never fire in the background.
    var isSceneActive = false

    private var lastReadSeq: Int?
    /// Rows per page, matching the server's default; a short page means no earlier history.
    private static let pageSize = 200
    /// Counts every `load` call, so a fetch issued after a reset always wins over one already
    /// in flight: the older load's answer is dropped instead of restoring the old conversation.
    private var loadCount = 0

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
        loadCount += 1
        let myLoad = loadCount
        isLoading = true
        defer {
            if myLoad == loadCount { isLoading = false }
        }
        do {
            let response = try await client.rows(botId: botId, limit: Self.pageSize)
            guard myLoad == loadCount else { return }
            if let current = generation, current == response.generation {
                // Same conversation: merge by seq so a newer streamed row is not dropped.
                merge(response.rows)
            } else {
                rows = response.rows
                generation = response.generation
            }
            hasEarlier = response.rows.count >= Self.pageSize
            error = nil
            await markReadIfNeeded(client: client)
        } catch is CancellationError {
            return
        } catch let error as TaskbotError {
            if Task.isCancelled { return }
            guard myLoad == loadCount else { return }
            if case .unauthorized = error {
                self.error = "Session expired."
                onUnauthorized?()
            } else {
                self.error = ChatErrorText.describe(error)
            }
        } catch {
            if Task.isCancelled { return }
            guard myLoad == loadCount else { return }
            self.error = "Could not load the conversation."
        }
    }

    /// Loads the page before the oldest row on screen, for "Load earlier".
    func loadEarlier(client: TaskbotClient) async {
        guard !isLoadingEarlier, let oldest = visibleRows.first?.seq else { return }
        isLoadingEarlier = true
        defer { isLoadingEarlier = false }
        do {
            let response = try await client.rows(botId: botId, beforeSeq: oldest, limit: Self.pageSize)
            guard generation == response.generation else { return }
            hasEarlier = response.rows.count >= Self.pageSize
            merge(response.rows)
            error = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            self.error = ChatErrorText.describe(error)
            handleUnauthorizedIfNeeded(error)
        }
    }

    /// Hands a `TaskbotError.unauthorized` to the session; every other error is shown as-is.
    func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }

    /// Reloads after a `cleared` or `switched` event: drop the rows, then fetch again. The fetch
    /// is always issued after the reset, so a load already in flight cannot bring the old
    /// conversation back.
    func reset(client: TaskbotClient) async {
        rows = []
        generation = nil
        hasEarlier = false
        onReset?()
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
        let row = try await client.sendMessage(botId: botId, text: text)
        // Show the message at once: while the connection is down no `rows` event will bring it.
        insert(row)
    }

    /// Adds one row the server just created, honouring generation boundaries.
    private func insert(_ row: Row) {
        guard row.botId == botId else { return }
        if let current = generation {
            if row.generation < current { return }
            if row.generation > current {
                rows = []
                generation = row.generation
            }
        } else {
            generation = row.generation
        }
        merge([row])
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
