import Foundation
import Observation
import TaskbotKit

/// The detail screen's state: the task thread and its drafts, plus the actions on them.
/// The list model replaces the task after every action so both screens agree.
@MainActor
@Observable
final class TaskDetailModel {
    private(set) var rows: [Row] = []
    private(set) var drafts: [TaskDraft] = []
    private(set) var isLoading = false
    var rowsError: String?
    var draftsError: String?
    var replyError: String?
    private(set) var isSendingReply = false

    /// Bumped after every drafts reload completes; draft cards watch it to unlock "Review changes".
    private(set) var reloadCount = 0

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?
    private var taskID: String?
    private var threadBotId: String?
    private weak var tasksModel: TasksModel?
    private var isTaskWorking = false
    private var pollTask: Task<Void, Never>?
    private var pollGeneration = 0

    var liveDrafts: [TaskDraft] {
        drafts.filter { $0.status != .discarded }
    }

    func configure(
        client: TaskbotClient,
        taskID: String,
        threadBotId: String?,
        tasksModel: TasksModel
    ) {
        self.client = client
        self.taskID = taskID
        if self.threadBotId != threadBotId {
            self.threadBotId = threadBotId
            rows = []
        }
        self.tasksModel = tasksModel
    }

    // MARK: - loading

    func loadAll() async {
        isLoading = true
        defer { isLoading = false }
        await loadRows()
        await loadDrafts()
        updatePolling()
    }

    /// Refreshes the task itself and then reloads rows and drafts.
    func refreshTask() async {
        guard let client, let taskID else { return }
        do {
            let tasks = try await client.tasks()
            if let updated = tasks.first(where: { $0.id == taskID }) {
                tasksModel?.replace(updated)
            }
        } catch {
            if error is CancellationError || Task.isCancelled { return }
            handleUnauthorizedIfNeeded(error)
        }
        await loadAll()
    }

    /// Called by draft cards after they act, so the card list always reflects the server.
    func reloadDrafts() async {
        await loadDrafts()
        updatePolling()
    }

    private func loadRows() async {
        guard let client, let threadBotId, !threadBotId.isEmpty else { return }
        do {
            let response = try await client.rows(botId: threadBotId)
            rows = response.rows
            rowsError = nil
        } catch is CancellationError {
        } catch {
            rowsError = TasksModel.errorMessage(from: error, fallback: "Could not load the thread.")
            handleUnauthorizedIfNeeded(error)
        }
    }

    private func loadDrafts() async {
        guard let client, let taskID else { return }
        do {
            drafts = try await client.drafts(taskId: taskID)
            draftsError = nil
            reloadCount += 1
        } catch is CancellationError {
        } catch {
            draftsError = TasksModel.errorMessage(from: error, fallback: "Could not load drafts.")
            handleUnauthorizedIfNeeded(error)
        }
    }

    /// Replaces a draft the client returned (send, save, discard), keeping the card in step.
    func adopt(_ draft: TaskDraft) {
        if let index = drafts.firstIndex(where: { $0.id == draft.id }) {
            drafts[index] = draft
        } else {
            drafts.append(draft)
        }
    }

    // MARK: - reply

    @discardableResult
    func sendReply(_ text: String, fileIds: [String] = []) async -> SendOutcome {
        guard let client, let taskID, !isSendingReply else { return .refused }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !fileIds.isEmpty else { return .refused }
        isSendingReply = true
        replyError = nil
        defer { isSendingReply = false }
        do {
            let updated = try await client.replyTask(id: taskID, text: trimmed, fileIds: fileIds)
            tasksModel?.replace(updated)
            if updated.state == .working {
                setTaskWorking(true)
            }
            await loadAll()
            return .success
        } catch is CancellationError {
            return .possiblySent
        } catch {
            if Task.isCancelled { return .possiblySent }
            replyError = TasksModel.errorMessage(from: error, fallback: "Reply failed to send.")
            handleUnauthorizedIfNeeded(error)
            if Self.isAmbiguousFailure(error) {
                return .possiblySent
            }
            return .failed
        }
    }

    /// A `.transport`, `.decoding` or 5xx server failure means the reply may or may not have been
    /// written, so the sent chips must never be deleted afterwards.
    static func isAmbiguousFailure(_ error: Error) -> Bool {
        if let error = error as? TaskbotError {
            switch error {
            case .transport, .decoding:
                return true
            case .server(let code, _) where code >= 500:
                return true
            default:
                return false
            }
        }
        return false
    }

    /// The outcome of a reply send. The view clears exactly the sent chips on `.success`; it
    /// marks the chips possibly sent (and never deletes them) on `.possiblySent`; `.failed`
    /// keeps the chips deletable; `.refused` changed nothing.
    enum SendOutcome {
        case success
        /// The chips may have been sent: keep them, but never delete their files.
        case possiblySent
        /// The reply failed with a message the model already showed; the chips stay deletable.
        case failed
        /// Nothing was attempted (no client, already sending, or nothing to send).
        case refused
    }

    // MARK: - polling

    func setTaskWorking(_ working: Bool) {
        let wasWorking = isTaskWorking
        isTaskWorking = working
        updatePolling()
        if wasWorking && !working {
            Task { @MainActor [weak self] in
                await self?.loadAll()
            }
        }
    }

    private var needsPolling: Bool {
        isTaskWorking || drafts.contains { $0.status == .sending }
    }

    /// Polls every 3 s while the task is working or any draft is sending; stops when it settles.
    private func updatePolling() {
        pollGeneration += 1
        let generation = pollGeneration
        pollTask?.cancel()
        pollTask = nil
        guard needsPolling else { return }
        pollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                if Task.isCancelled { return }
                guard let self else { return }
                await self.loadRows()
                await self.loadDrafts()
                if !self.needsPolling {
                    if self.pollGeneration == generation {
                        self.pollTask = nil
                    }
                    return
                }
            }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    /// Hands a `TaskbotError.unauthorized` to the session; every other error is shown as-is.
    func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }
}
