import Foundation
import Observation
import TaskbotKit

/// One group of the memory list, following the web's grouping.
enum MemoryGroupKey: Hashable {
    case proposed
    case stale
    case active
    case outdated
}

/// A group of memories with its title and items.
struct MemoryGroupSection: Identifiable {
    let key: MemoryGroupKey
    let title: String
    var items: [SharedMemory]

    var id: MemoryGroupKey { key }
}

/// The app's Memory screen state: the fetched memories, the four groups and the actions.
@MainActor
@Observable
final class MemoryModel {
    private(set) var memories: [SharedMemory] = []
    private(set) var isLoading = false
    private(set) var hasLoaded = false
    var loadError: String?
    var actionError: String?

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?

    func setClient(_ client: TaskbotClient?) {
        self.client = client
    }

    // MARK: - grouping (the web's rule)

    /// Waiting for you (proposed), Check this (active and stale), Remembered (active, not stale), Outdated.
    static func sections(from memories: [SharedMemory]) -> [MemoryGroupSection] {
        let groups: [(MemoryGroupKey, String, (SharedMemory) -> Bool)] = [
            (.proposed, "Waiting for you", { $0.status == .proposed }),
            (.stale, "Check this", { $0.status == .active && $0.stale }),
            (.active, "Remembered", { $0.status == .active && !$0.stale }),
            (.outdated, "Outdated", { $0.status == .outdated }),
        ]
        return groups.compactMap { key, title, matches in
            let items = memories.filter(matches)
            guard !items.isEmpty else { return nil }
            return MemoryGroupSection(key: key, title: title, items: items)
        }
    }

    /// The memory another memory replaces, for the "Replaces" line.
    func memory(id: String) -> SharedMemory? {
        memories.first { $0.id == id }
    }

    // MARK: - loading

    /// Bumped on every reload so a superseded or stale response never writes its result.
    private var reloadGeneration = 0

    func reload() async {
        guard let client else { return }
        reloadGeneration += 1
        let generation = reloadGeneration
        isLoading = true
        defer {
            if generation == reloadGeneration { isLoading = false }
        }
        do {
            let result = try await client.memories()
            guard generation == reloadGeneration, !Task.isCancelled else { return }
            memories = result
            hasLoaded = true
            loadError = nil
        } catch is CancellationError {
            // A cancelled request leaves the state alone.
        } catch {
            guard generation == reloadGeneration, !Task.isCancelled else { return }
            loadError = Self.errorMessage(from: error, fallback: "Could not load memories.")
            handleUnauthorizedIfNeeded(error)
        }
    }

    // MARK: - actions

    /// Adds a memory; returns the error to show in the sheet, or nil when it succeeded.
    @discardableResult
    func add(kind: MemoryKind, subject: String, text: String) async -> String? {
        guard let client else { return "Not signed in." }
        actionError = nil
        do {
            _ = try await client.createMemory(kind: kind, subject: subject, text: text)
            await reload()
            return nil
        } catch {
            let message = Self.errorMessage(from: error, fallback: "Could not add the memory.")
            actionError = message
            handleUnauthorizedIfNeeded(error)
            return message
        }
    }

    /// Remembers a proposed memory (PATCH `{ status: "active" }`).
    func remember(_ memory: SharedMemory) async {
        await patch(memory.id, patch: SharedMemoryPatch(status: .active), fallback: "Could not remember this.")
    }

    /// Marks an active memory outdated (PATCH `{ status: "outdated" }`).
    func markOutdated(_ memory: SharedMemory) async {
        await patch(memory.id, patch: SharedMemoryPatch(status: .outdated), fallback: "Could not mark this outdated.")
    }

    /// Edits a memory; fields that did not change are omitted from the patch. Returns whether
    /// it succeeded so the edit form can close on success and keep the typed text on failure.
    @discardableResult
    func edit(_ memory: SharedMemory, kind: MemoryKind, subject: String, text: String) async -> Bool {
        // A memory whose kind arrived unknown keeps it out of the patch: sending
        // `kind: "unknown"` would pin it to unknown on the server.
        let kindWasKnown = memory.kind != .unknown
        var changes = SharedMemoryPatch()
        if (kindWasKnown || kind != .unknown) && kind != memory.kind {
            changes.kind = kind
        }
        if subject != memory.subject {
            changes.subject = subject
        }
        if text != memory.text {
            changes.text = text
        }
        guard changes.kind != nil || changes.subject != nil || changes.text != nil else { return true }
        return await patch(memory.id, patch: changes, fallback: "Could not save this.")
    }

    func delete(_ memory: SharedMemory) async {
        guard let client else { return }
        actionError = nil
        do {
            try await client.deleteMemory(id: memory.id)
            memories.removeAll { $0.id == memory.id }
        } catch {
            actionError = Self.errorMessage(from: error, fallback: "Could not delete this.")
            handleUnauthorizedIfNeeded(error)
        }
    }

    @discardableResult
    private func patch(_ id: String, patch: SharedMemoryPatch, fallback: String) async -> Bool {
        guard let client else { return false }
        actionError = nil
        do {
            _ = try await client.updateMemory(id: id, patch: patch)
            await reload()
            return true
        } catch {
            actionError = Self.errorMessage(from: error, fallback: fallback)
            handleUnauthorizedIfNeeded(error)
            return false
        }
    }

    /// Hands a `TaskbotError.unauthorized` to the session; every other error is shown as-is.
    func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }

    static func errorMessage(from error: Error, fallback: String) -> String {
        guard let error = error as? TaskbotError else { return fallback }
        switch error {
        case .conflict(let message), .server(_, let message), .decoding(let message), .transport(let message):
            return message.isEmpty ? fallback : message
        case .unauthorized:
            return "Session expired. Sign in again."
        case .notFound:
            return fallback
        }
    }
}
