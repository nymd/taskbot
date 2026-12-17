import Foundation
import Observation
import WidgetKit
import TaskbotKit

/// The open inbox: one fetch shared by the Needs you view and the tab badge.
@MainActor
@Observable
final class InboxStore {
    var items: [InboxItem] = []
    var loadError: String?
    var isLoading = false

    /// Open items with urgent or normal priority, the Needs you badge count.
    var badge: Int {
        items.filter { $0.priority == .urgent || $0.priority == .normal }.count
    }

    private var client: TaskbotClient?
    private var reloadAgain = false
    private var runningReload: Task<Void, Never>?
    private var reloadGeneration = 0

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    /// Points the store at the signed-in client; call before `reload`.
    func setClient(_ client: TaskbotClient?) {
        self.client = client
    }

    /// Empties the store after a sign-out so a late response cannot repopulate it.
    func clear() {
        items = []
        loadError = nil
        reloadGeneration += 1
        runningReload = nil
        reloadAgain = false
        setClient(nil)
    }

    /// Awaits any in-flight reload so the caller can inspect a consistent item list.
    func awaitInFlight() async {
        await runningReload?.value
    }

    /// Fetches the open inbox. Overlapping requests are coalesced: at most one reload runs at a
    /// time and one more follows when requests arrived while it was running, so an older response
    /// can never overwrite a newer one.
    func reload() async {
        guard client != nil else { return }
        if let running = runningReload {
            reloadAgain = true
            await running.value
            return
        }
        let task = Task { @MainActor [weak self] () -> Void in await self?.performReload() }
        runningReload = task
        await task.value
    }

    private func performReload() async {
        let generation = reloadGeneration
        guard let client else {
            runningReload = nil
            return
        }
        isLoading = true
        defer {
            isLoading = false
            if reloadGeneration == generation {
                runningReload = nil
            }
        }
        repeat {
            reloadAgain = false
            guard reloadGeneration == generation, self.client === client else { return }
            do {
                let fetched = try await client.inbox(status: .open)
                guard reloadGeneration == generation, self.client === client else { return }
                items = fetched
                loadError = nil
                WidgetCenter.shared.reloadAllTimelines()
            } catch let error as TaskbotError {
                guard reloadGeneration == generation, self.client === client else { return }
                if case .unauthorized = error {
                    loadError = nil
                    onUnauthorized?()
                } else {
                    loadError = "Could not load your inbox."
                }
            } catch {
                guard reloadGeneration == generation, self.client === client else { return }
                loadError = "Could not load your inbox."
            }
        } while reloadAgain
    }

    /// Marks an item done, dismissed or snoozed and refreshes the list.
    func update(_ id: String, status: InboxStatus, snoozedUntil: Int? = nil) async throws {
        guard let client else { return }
        do {
            _ = try await client.updateInboxItem(id: id, status: status, snoozedUntil: snoozedUntil)
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                onUnauthorized?()
            }
            throw error
        }
        await reload()
    }

    func setArea(_ id: String, area: Area?) async throws {
        guard let client else { return }
        do {
            try await client.setInboxItemArea(id: id, area: area)
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                onUnauthorized?()
            }
            throw error
        }
        await reload()
    }
}
