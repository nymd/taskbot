import Foundation
import Observation
import TaskbotKit

/// Which section of the task list a task belongs to, following the web's rule.
enum TaskSectionKey: Hashable {
    case important
    case suggested
    case resolved
}

/// The app's task list state: the fetched tasks, the actions and the polling loop.
/// The detail screen reads its task through `task(id:)` and every action result replaces the
/// task here, so the list and the detail always agree.
@MainActor
@Observable
final class TasksModel {
    private(set) var tasks: [TaskItem] = []
    private(set) var isLoading = false
    var loadError: String?
    /// Shown when a push link's task is missing after a successful load; kept apart from `loadError`
    /// so a failed load never re-triggers link resolution.
    var linkMessage: String?

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?
    private var pollTask: Task<Void, Never>?
    private var pollGeneration = 0
    private var tabVisible = false

    // MARK: - classification (the web's rule)

    /// Done -> resolved; todo and not important -> suggested; everything else -> important.
    static func sectionKey(of task: TaskItem) -> TaskSectionKey {
        if task.state == .done { return .resolved }
        if task.state == .todo && !task.important { return .suggested }
        return .important
    }

    /// Search matches title, summary and note, case-insensitively; an empty query matches all.
    static func matchesSearch(_ task: TaskItem, _ query: String) -> Bool {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return true }
        return task.title.lowercased().contains(q)
            || task.summary.lowercased().contains(q)
            || task.note.lowercased().contains(q)
    }

    /// Sections in display order: Important, Suggested, Resolved; newest `updatedAt` first.
    static func sections(from tasks: [TaskItem], tab: TaskListTab, area: TaskAreaFilter, search: String) -> [TaskSection] {
        var result: [TaskSection] = [
            TaskSection(key: .important, title: "Important", items: []),
            TaskSection(key: .suggested, title: "Suggested", items: []),
            TaskSection(key: .resolved, title: "Resolved", items: []),
        ]
        for task in tasks {
            if !matchesArea(task, area) { continue }
            if !matchesSearch(task, search) { continue }
            if let index = result.firstIndex(where: { $0.key == sectionKey(of: task) }) {
                result[index].items.append(task)
            }
        }
        for i in result.indices {
            result[i].items.sort { $0.updatedAt > $1.updatedAt }
        }
        if tab == .suggested {
            result = result.filter { $0.key == .suggested }
        }
        return result
    }

    private static func matchesArea(_ task: TaskItem, _ filter: TaskAreaFilter) -> Bool {
        switch filter {
        case .all: return true
        case .work: return task.area == .work
        case .personal: return task.area == .personal
        }
    }

    /// A task matching the search is shown even inside a collapsed section.
    static func isSearching(_ search: String) -> Bool {
        !search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    // MARK: - client

    func setClient(_ client: TaskbotClient?) {
        self.client = client
    }

    func task(id: String) -> TaskItem? {
        tasks.first { $0.id == id }
    }

    func replace(_ task: TaskItem) {
        if let index = tasks.firstIndex(where: { $0.id == task.id }) {
            tasks[index] = task
        } else {
            tasks.append(task)
        }
        startPollingIfNeeded()
    }

    // MARK: - loading and polling

    private var reloadTask: Task<Bool, Never>?
    private var reloadAgainRequested = false
    /// Counts every reload pass, including the extra pass a joining caller asks for. Only a
    /// pass started after a push link arrived may resolve it.
    private var reloadPassCount = 0
    /// The pass number of the newest reload pass that succeeded; a cancelled pass never sets it.
    private(set) var lastSuccessfulReloadPass = 0

    /// The number of reload passes started so far; any reload starting later has a higher number.
    func currentReloadPass() -> Int {
        reloadPassCount
    }

    /// Reloads the list. A caller arriving while a reload is already running awaits the same
    /// run instead of starting its own, and the run performs one more pass afterwards so the
    /// list is fresh for everyone.
    @discardableResult
    func reload() async -> Bool {
        guard let client else { return false }
        if let running = reloadTask {
            reloadAgainRequested = true
            return await running.value
        }
        let task = Task { @MainActor [weak self] in
            var loaded = false
            repeat {
                guard let self else { return loaded }
                self.reloadAgainRequested = false
                loaded = await self.loadOnce()
            } while self?.reloadAgainRequested == true
            self?.reloadTask = nil
            return loaded
        }
        reloadTask = task
        return await task.value
    }

    private func loadOnce() async -> Bool {
        guard let client else { return false }
        reloadPassCount += 1
        let pass = reloadPassCount
        isLoading = true
        defer { isLoading = false }
        var loaded = false
        do {
            tasks = try await client.tasks()
            loadError = nil
            loaded = true
            lastSuccessfulReloadPass = pass
        } catch is CancellationError {
        } catch {
            loadError = Self.errorMessage(from: error, fallback: "Could not load tasks.")
            handleUnauthorizedIfNeeded(error)
        }
        startPollingIfNeeded()
        return loaded
    }

    /// Hands a `TaskbotError.unauthorized` to the session; every other error is shown as-is.
    func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }

    /// Polls every 5 s while the Tasks tab is visible and any task is `.working`; stops when the state settles.
    private func startPollingIfNeeded() {
        guard tabVisible, pollTask == nil, tasks.contains(where: { $0.state == .working }) else { return }
        pollGeneration += 1
        let generation = pollGeneration
        pollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                if Task.isCancelled { return }
                guard let self else { return }
                await self.reload()
                if !self.tasks.contains(where: { $0.state == .working }) {
                    if self.pollGeneration == generation {
                        self.pollTask = nil
                    }
                    return
                }
            }
        }
    }

    func setTabVisible(_ visible: Bool) {
        tabVisible = visible
        if visible {
            startPollingIfNeeded()
        } else {
            stopPolling()
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    // MARK: - actions

    /// Starts a task; the updated task replaces the stored one and polling begins.
    func start(id: String) async throws -> TaskItem {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        let task = try await client.startTask(id: id)
        replace(task)
        startPollingIfNeeded()
        return task
    }

    func create(title: String) async throws -> TaskItem {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        let task = try await client.createTask(title: title)
        replace(task)
        return task
    }

    func complete(id: String) async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        try await client.completeTask(id: id)
        await reload()
    }

    func delete(id: String) async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        try await client.deleteTask(id: id)
        tasks.removeAll { $0.id == id }
    }

    func setArea(id: String, area: Area?) async throws {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        try await client.setTaskArea(id: id, area: area)
        await reload()
    }

    static func errorMessage(from error: Error, fallback: String) -> String {
        guard let error = error as? TaskbotError else { return fallback }
        switch error {
        case .conflict(let message), .server(_, let message), .decoding(let message), .transport(let message):
            return message.isEmpty ? fallback : message
        case .unauthorized, .notFound:
            return fallback
        }
    }
}

/// One section of the task list with its tasks.
struct TaskSection: Identifiable {
    let key: TaskSectionKey
    let title: String
    var items: [TaskItem]

    var id: TaskSectionKey { key }
}

/// The list's segmented control: All shows every section, Suggested only the Suggested one.
enum TaskListTab: Hashable {
    case all
    case suggested
}

/// The list's area filter.
enum TaskAreaFilter: Hashable {
    case all
    case work
    case personal
}
