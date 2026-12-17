import Foundation
import Observation
import TaskbotKit

/// Where one Automation subscreen's load ended up. Every screen follows this shape: until it has
/// loaded nothing is editable, so no control can write before the server's values are known.
enum AutomationLoadState<Value> {
    case loading
    case loaded(Value)
    case failed(String)
}

/// A routine row with its own in-flight flags; the toggle reverts when enabling answers 409.
struct AutomationRoutineRow: Identifiable, Equatable {
    let botId: String
    let botName: String
    var routine: AutomationRoutine
    var isBusy = false

    var id: String { routine.id }
}

/// The Automation screen's state: every subscreen's data, and the calls that write to the server.
/// Each writing call takes only the field the user changed, so a partial body goes out and the
/// server keeps the rest. Nothing is written while a load has failed.
@MainActor
@Observable
final class AutomationModel {
    // MARK: - loaded state

    private(set) var pauseState: AutomationLoadState<Bool> = .loading
    private(set) var activityState: AutomationLoadState<[AutomationActivityEntry]> = .loading
    private(set) var budgetState: AutomationLoadState<AutonomyBudget> = .loading
    private(set) var scannerState: AutomationLoadState<AutomationScannerSettings> = .loading
    private(set) var briefingsState: AutomationLoadState<AutomationBriefingSettings> = .loading
    private(set) var checkinsState: AutomationLoadState<AutomationCheckins> = .loading
    private(set) var hoursState: AutomationLoadState<AutomationNotificationHours> = .loading
    private(set) var permissionsState: AutomationLoadState<[AutomationPermissionRule]> = .loading
    private(set) var routinesState: AutomationLoadState<[AutomationRoutineRow]> = .loading

    /// The message of the last failed call, shown on the subscreen that made it.
    var actionError: String?

    /// The last successful result of a "do it now" call, per action, so a scan's note never
    /// appears on the check-in row.
    private(set) var scanNote: String?
    private(set) var checkinNote: String?

    /// Set when a scan or a check-in starts, so the row can say so.
    private(set) var isActing = false

    /// True while a check-in-times commit is in flight, so the rows can disable themselves.
    private(set) var isSavingTimes = false

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?
    private var loadTask: Task<Void, Never>?
    private var hasLoadedOnce = false

    /// Pending time-picker commits, one per field key. A wheel change stores the latest value and
    /// restarts a short timer, so one PUT goes out per burst of wheel turns; writes are
    /// serialized so two PUTs never overlap.
    private var pendingTimeCommits: [String: (value: String, ready: Bool, apply: @MainActor (String) async -> Void)] = [:]
    private var timeCommitTask: Task<Void, Never>?
    private var writeQueue: Task<Void, Never>?

    func setClient(_ client: TaskbotClient?) {
        if let client, let existing = self.client, ObjectIdentifier(client) == ObjectIdentifier(existing) {
            return
        }
        self.client = client
        hasLoadedOnce = false
    }

    /// Cancels the in-flight load and clears the error, so no cancellation is ever shown as one.
    func cancelLoad() {
        loadTask?.cancel()
        loadTask = nil
        actionError = nil
    }

    /// Starts the load once: a second call while one runs is ignored, so pushing a subscreen
    /// never cancels the root's load and popping it never starts a second one. A pending time
    /// commit is drained first, so a reload can never drop it silently.
    func startLoad() {
        guard client != nil, loadTask == nil else { return }
        let task: Task<Void, Never> = Task { [weak self] in
            guard let self else { return }
            await self.drainPendingCommits()
            await self.reload(reset: !self.hasLoadedOnce)
        }
        loadTask = task
        Task { [weak self] in
            _ = await task.result
            if let self, self.loadTask == task { self.loadTask = nil }
        }
    }

    /// Sends any pending time-picker commits through the write queue before a load starts, so a
    /// pending commit is never dropped silently.
    private func drainPendingCommits() async {
        guard !pendingTimeCommits.isEmpty else { return }
        let pending = pendingTimeCommits
        pendingTimeCommits = [:]
        timeCommitTask?.cancel()
        timeCommitTask = nil
        await serialized {
            for (key, item) in pending.sorted(by: { $0.key < $1.key }) {
                guard !Task.isCancelled else { return }
                guard item.ready else {
                    self.actionError = "Wait for the screen to finish loading before changing a time."
                    continue
                }
                await item.apply(item.value)
            }
        }
    }

    // MARK: - convenience accessors for the views

    var isPaused: Bool? {
        if case .loaded(let paused) = pauseState { return paused }
        return nil
    }

    var activity: [AutomationActivityEntry]? {
        if case .loaded(let entries) = activityState { return entries }
        return nil
    }

    var budget: AutonomyBudget? {
        if case .loaded(let value) = budgetState { return value }
        return nil
    }

    var scanner: AutomationScannerSettings? {
        if case .loaded(let value) = scannerState { return value }
        return nil
    }

    var briefings: AutomationBriefingSettings? {
        if case .loaded(let value) = briefingsState { return value }
        return nil
    }

    var checkins: AutomationCheckins? {
        if case .loaded(let value) = checkinsState { return value }
        return nil
    }

    var hours: AutomationNotificationHours? {
        if case .loaded(let value) = hoursState { return value }
        return nil
    }

    var permissions: [AutomationPermissionRule]? {
        if case .loaded(let rules) = permissionsState { return rules }
        return nil
    }

    var routines: [AutomationRoutineRow] {
        if case .loaded(let rows) = routinesState { return rows }
        return []
    }

    // MARK: - loading

    /// Loads everything the Automation screen shows, one call after another. Reads only: a
    /// subscreen never writes while it loads, so opening the screen sends no PUT.
    func reload() async {
        await reload(reset: false)
    }

    private func reload(reset: Bool) async {
        guard let client else { return }
        guard !Task.isCancelled else { return }
        if reset {
            pauseState = .loading
            activityState = .loading
            budgetState = .loading
            scannerState = .loading
            briefingsState = .loading
            checkinsState = .loading
            hoursState = .loading
            permissionsState = .loading
            routinesState = .loading
        }
        await loadPause()
        await loadActivity()
        await loadBudget()
        await loadScanner()
        await loadBriefings()
        await loadCheckins()
        await loadHours()
        await loadPermissions()
        await loadRoutines()
        hasLoadedOnce = true
    }

    private func loadPause() async {
        guard let client else { return }
        do {
            pauseState = .loaded(try await client.autonomy().paused)
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            pauseState = .failed(Self.errorText(from: error, fallback: "Could not load the pause switch."))
            reportUnauthorized(error)
        }
    }

    private func loadActivity() async {
        guard let client else { return }
        do {
            activityState = .loaded(try await client.autonomyActivity())
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            activityState = .failed(Self.errorText(from: error, fallback: "Could not load the activity."))
            reportUnauthorized(error)
        }
    }

    private func loadBudget() async {
        guard let client else { return }
        do {
            budgetState = .loaded(try await client.autonomyBudget())
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            budgetState = .failed(Self.errorText(from: error, fallback: "Could not load the background budget."))
            reportUnauthorized(error)
        }
    }

    private func loadScanner() async {
        guard let client else { return }
        do {
            scannerState = .loaded(try await client.scanner())
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            scannerState = .failed(Self.errorText(from: error, fallback: "Could not load the scan settings."))
            reportUnauthorized(error)
        }
    }

    private func loadBriefings() async {
        guard let client else { return }
        do {
            briefingsState = .loaded(try await client.briefings())
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            briefingsState = .failed(Self.errorText(from: error, fallback: "Could not load the briefings."))
            reportUnauthorized(error)
        }
    }

    private func loadCheckins() async {
        guard let client else { return }
        do {
            checkinsState = .loaded(try await client.checkins())
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            checkinsState = .failed(Self.errorText(from: error, fallback: "Could not load the check-ins."))
            reportUnauthorized(error)
        }
    }

    private func loadHours() async {
        guard let client else { return }
        do {
            hoursState = .loaded(try await client.notificationHours())
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            hoursState = .failed(Self.errorText(from: error, fallback: "Could not load the notification hours."))
            reportUnauthorized(error)
        }
    }

    private func loadPermissions() async {
        guard let client else { return }
        do {
            permissionsState = .loaded(try await client.permissions())
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            permissionsState = .failed(Self.errorText(from: error, fallback: "Could not load the permissions."))
            reportUnauthorized(error)
        }
    }

    /// Routines belong to a bot, so every bot is listed and their routines gathered one after
    /// another: one call per bot keeps the server quiet.
    private func loadRoutines() async {
        guard let client else { return }
        do {
            let bots = try await client.bots().bots
            var rows: [AutomationRoutineRow] = []
            for bot in bots {
                let found = try await client.routines(botId: bot.id)
                rows.append(contentsOf: found.map { AutomationRoutineRow(botId: bot.id, botName: bot.name, routine: $0) })
            }
            routinesState = .loaded(rows)
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            routinesState = .failed(Self.errorText(from: error, fallback: "Could not load the routines."))
            reportUnauthorized(error)
        }
    }

    /// Hands a `TaskbotError.unauthorized` to the session; every other error is shown as text.
    private func reportUnauthorized(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }

    /// Schedules a time-picker commit: the latest value for `key` wins, and the call goes out
    /// once the wheel has been still for a moment. Writes are serialized.
    func commitTimeLater(key: String, value: String, ready: Bool, apply: @escaping @MainActor (String) async -> Void) {
        pendingTimeCommits[key] = (value, ready, apply)
        timeCommitTask?.cancel()
        timeCommitTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(700))
            guard !Task.isCancelled, let self else { return }
            let pending = self.pendingTimeCommits
            self.pendingTimeCommits = [:]
            await self.serialized {
                for (key, item) in pending.sorted(by: { $0.key < $1.key }) {
                    guard !Task.isCancelled else { return }
                    guard item.ready else {
                        self.actionError = "Wait for the screen to finish loading before changing a time."
                        continue
                    }
                    await item.apply(item.value)
                }
            }
        }
    }

    /// Runs one write after any earlier one finished, so two PUTs never overlap.
    private func serialized(_ body: @escaping @MainActor () async -> Void) async {
        let previous = writeQueue
        let task = Task { [weak self] in
            _ = await previous?.value
            await body()
        }
        writeQueue = task
        await task.value
    }

    // MARK: - autonomy

    func setPaused(_ paused: Bool) async {
        guard let client, case .loaded = pauseState else { return }
        let previous = pauseState
        pauseState = .loaded(paused)
        do {
            let updated = try await client.setAutonomyPaused(paused: paused)
            pauseState = .loaded(updated.paused)
            actionError = nil
        } catch is CancellationError {
            pauseState = previous
        } catch {
            if Task.isCancelled {
                pauseState = previous
                return
            }
            pauseState = previous
            actionError = Self.errorText(from: error, fallback: "Could not change the pause switch.")
            reportUnauthorized(error)
        }
    }

    // MARK: - background budget

    /// Saves the daily cap. `perDay` must already be a whole number in 0..10000: the screen never
    /// hands over an empty or non-numeric value, and 0 stops background work.
    func setBudget(perDay: Int) async {
        guard let client, case .loaded = budgetState else { return }
        guard (0...10000).contains(perDay) else {
            actionError = "Enter a number of background turns from 0 to 10000."
            return
        }
        do {
            budgetState = .loaded(try await client.setAutonomyBudget(perDay: perDay))
            actionError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not save the background budget.")
            reportUnauthorized(error)
        }
    }

    // MARK: - scanner

    func setScannerEnabled(_ enabled: Bool) async {
        guard let client, case .loaded = scannerState else { return }
        do {
            scannerState = .loaded(try await client.updateScanner(enabled: enabled))
            actionError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not change the scan settings.")
            reportUnauthorized(error)
        }
    }

    func setScannerInterval(intervalMin: Int) async {
        guard let client, case .loaded = scannerState else { return }
        guard (15...1440).contains(intervalMin) else {
            actionError = "Enter a scan interval from 15 to 1440 minutes."
            return
        }
        do {
            scannerState = .loaded(try await client.updateScanner(intervalMin: intervalMin))
            actionError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not save the scan interval.")
            reportUnauthorized(error)
        }
    }

    func scanNow() async {
        guard let client, case .loaded = scannerState else { return }
        isActing = true
        defer { isActing = false }
        do {
            let result = try await client.scanNow()
            scanNote = result.started
                ? "Started. Taskbot is looking across your connected apps."
                : "Nothing started. Taskbot is paused, busy, or has no connected apps."
            actionError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not start the scan.")
            reportUnauthorized(error)
        }
    }

    // MARK: - briefings

    func updateBriefings(morningEnabled: Bool? = nil, morningTime: String? = nil, eveningEnabled: Bool? = nil, eveningTime: String? = nil, weeklyEnabled: Bool? = nil, weeklyDay: Int? = nil, weeklyTime: String? = nil, prepEnabled: Bool? = nil, prepLeadMin: Int? = nil, conflictsEnabled: Bool? = nil, followupEnabled: Bool? = nil, timezone: String? = nil) async {
        guard let client, case .loaded = briefingsState else { return }
        do {
            let updated = try await client.updateBriefings(
                morningEnabled: morningEnabled,
                morningTime: morningTime,
                eveningEnabled: eveningEnabled,
                eveningTime: eveningTime,
                weeklyEnabled: weeklyEnabled,
                weeklyDay: weeklyDay,
                weeklyTime: weeklyTime,
                prepEnabled: prepEnabled,
                prepLeadMin: prepLeadMin,
                conflictsEnabled: conflictsEnabled,
                followupEnabled: followupEnabled,
                timezone: timezone
            )
            briefingsState = .loaded(updated)
            actionError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not save the briefings.")
            reportUnauthorized(error)
        }
    }

    func useDeviceTimezoneForBriefings() async {
        await updateBriefings(timezone: AutomationShared.deviceTimezone)
    }

    // MARK: - check-ins

    func setCheckinsEnabled(_ enabled: Bool) async {
        guard let client, case .loaded = checkinsState else { return }
        do {
            checkinsState = .loaded(try await client.updateCheckins(enabled: enabled))
            actionError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not change the check-ins.")
            reportUnauthorized(error)
        }
    }

    /// Saves the whole list of times; the server drops times that are not `HH:MM` and keeps six.
    /// Serialized through the write queue so two quick removals never interleave and bring a
    /// removed time back.
    func setCheckinTimes(_ times: [String]) async {
        guard case .loaded = checkinsState else { return }
        isSavingTimes = true
        await serialized {
            guard let client = self.client, case .loaded = self.checkinsState else { return }
            do {
                self.checkinsState = .loaded(try await client.updateCheckins(times: times))
                self.actionError = nil
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
                self.actionError = Self.errorText(from: error, fallback: "Could not save the check-in times.")
                self.reportUnauthorized(error)
            }
        }
        isSavingTimes = false
    }

    func useDeviceTimezoneForCheckins() async {
        guard let client, case .loaded = checkinsState else { return }
        do {
            checkinsState = .loaded(try await client.updateCheckins(timezone: AutomationShared.deviceTimezone))
            actionError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not change the check-in timezone.")
            reportUnauthorized(error)
        }
    }

    func checkInNow() async {
        guard let client, case .loaded = checkinsState else { return }
        isActing = true
        defer { isActing = false }
        do {
            try await client.checkInNow()
            checkinNote = "Check-in sent."
            actionError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not check in now.")
            reportUnauthorized(error)
        }
    }

    // MARK: - notification hours

    func setNotificationHours(workStart: String? = nil, workEnd: String? = nil) async {
        guard let client, case .loaded = hoursState else { return }
        do {
            hoursState = .loaded(try await client.updateNotificationHours(workStart: workStart, workEnd: workEnd))
            actionError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not save the notification hours.")
            reportUnauthorized(error)
        }
    }

    /// The notification hours only mean something once a row exists: the server treats a missing
    /// row as "no restriction", so the first edit is what saves one.
    func useDeviceTimezoneForNotificationHours() async {
        guard let client, case .loaded = hoursState else { return }
        do {
            hoursState = .loaded(try await client.updateNotificationHours(timezone: AutomationShared.deviceTimezone))
            actionError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not change the timezone.")
            reportUnauthorized(error)
        }
    }

    // MARK: - routines

    /// Turning a routine on can answer 409 when the bot is at its routine limit; the row then
    /// reloads and the switch shows the server's state again.
    func setRoutineEnabled(_ row: AutomationRoutineRow, enabled: Bool) async {
        guard let client, case .loaded = routinesState else { return }
        markBusy(row.id, busy: true)
        do {
            let routine = try await client.setRoutineEnabled(id: row.id, enabled: enabled)
            replaceRoutine(routine)
            actionError = nil
        } catch is CancellationError {
            markBusy(row.id, busy: false)
        } catch {
            markBusy(row.id, busy: false)
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not change the routine.")
            reportUnauthorized(error)
        }
    }

    /// Runs a routine now. The row reloads afterwards so its next-run time is the server's.
    func runRoutine(_ row: AutomationRoutineRow) async {
        guard let client, case .loaded = routinesState else { return }
        markBusy(row.id, busy: true)
        do {
            try await client.runRoutine(id: row.id)
            actionError = nil
        } catch is CancellationError {
            markBusy(row.id, busy: false)
            return
        } catch {
            markBusy(row.id, busy: false)
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not run the routine.")
            reportUnauthorized(error)
        }
        await reloadRoutines()
    }

    func deleteRoutine(_ row: AutomationRoutineRow) async {
        guard let client, case .loaded = routinesState else { return }
        do {
            try await client.deleteRoutine(id: row.id)
            routinesState = .loaded(routines.filter { $0.id != row.id })
            actionError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = Self.errorText(from: error, fallback: "Could not delete the routine.")
            reportUnauthorized(error)
        }
    }

    /// Marks one row busy or idle without touching the rest of the list.
    private func markBusy(_ id: String, busy: Bool) {
        guard case .loaded(var rows) = routinesState else { return }
        guard let index = rows.firstIndex(where: { $0.id == id }) else { return }
        rows[index].isBusy = busy
        routinesState = .loaded(rows)
    }

    private func replaceRoutine(_ routine: AutomationRoutine) {
        guard case .loaded(let rows) = routinesState else { return }
        var updated = rows
        if let index = updated.firstIndex(where: { $0.id == routine.id }) {
            updated[index].routine = routine
            updated[index].isBusy = false
        }
        routinesState = .loaded(updated)
    }

    /// Reloads the routines alone, for the row list's own pull-to-refresh.
    func reloadRoutines() async {
        await loadRoutines()
    }

    // MARK: - errors

    /// A `TaskbotError` becomes a sentence: 404 has no message, so the caller's fallback stands.
    static func errorText(from error: Error, fallback: String) -> String {
        if error is CancellationError { return fallback }
        guard let error = error as? TaskbotError else { return fallback }
        switch error {
        case .conflict(let message), .server(_, let message), .decoding(let message), .transport(let message):
            return message.isEmpty ? fallback : message
        case .unauthorized, .notFound:
            return fallback
        }
    }
}
