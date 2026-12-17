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

/// One settings change that has not been confirmed by the server yet: the patch stands in for
/// the server's answer until the PUT answers, so the screen shows the user's intent at once.
/// Every patch sets whole fields to values captured at the tap, so reapplying a pending patch
/// on top of a newer answer or a revert is always idempotent.
private struct PendingSettingsWrite<Value> {
    let id = UUID()
    let patch: (Value) -> Value
}

/// One screen's last server truth plus the changes that have not been confirmed yet. The
/// confirmed value is replaced on every successful load and every successful write; the pending
/// patches are reapplied on top of whatever the server answers, or of the last confirmation when
/// a write fails, so a quick second change is never lost and a failed one never sticks.
private final class SettingsStore<Value> {
    var confirmed: Value?
    private var writes: [PendingSettingsWrite<Value>] = []

    func reset() {
        confirmed = nil
        writes = []
    }

    /// Records a change and returns its id; the caller then shows `optimistic(from:)` at once.
    func begin(_ patch: @escaping (Value) -> Value) -> UUID {
        let write = PendingSettingsWrite(patch: patch)
        writes.append(write)
        return write.id
    }

    /// The value the screen should show now: the current value with every pending change,
    /// newest last, applied on top.
    func optimistic(from current: Value) -> Value {
        writes.reduce(current) { $1.patch($0) }
    }

    /// The screen's value after a successful write: the server's answer with the changes that
    /// are still in flight reapplied on top.
    func succeed(_ id: UUID, answer: Value) -> Value {
        confirmed = answer
        writes.removeAll { $0.id == id }
        return writes.reduce(answer) { $1.patch($0) }
    }

    /// The screen's value after a failed write: the last confirmed value — or the value from
    /// before the change — with the changes that are still in flight reapplied on top.
    func fail(_ id: UUID, fallback: Value) -> Value {
        writes.removeAll { $0.id == id }
        let base = confirmed ?? fallback
        return writes.reduce(base) { $1.patch($0) }
    }
}

/// The Automation screen's state: every subscreen's data, and the calls that write to the server.
/// Each writing call takes only the field the user changed, so a partial body goes out and the
/// server keeps the rest. Nothing is written while a load has failed. Writes are serialized,
/// applied optimistically, and reconciled with the server's answer, and every load carries a
/// generation number so a stale answer can never overwrite a newer change.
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

    /// A per-bot note from a load that succeeded for every other bot; it is part of the load, not
    /// an action error, so toggling or re-entering the screen does not clear it.
    private(set) var routinesLoadNote: String?

    /// The last failed call per subscreen, so an error only ever shows on the screen that made it.
    private var actionErrors: [AutomationScreen: String] = [:]

    /// The last successful result of a "do it now" call, per action, so a scan's note never
    /// appears on the check-in row.
    private(set) var scanNote: String?
    private(set) var checkinNote: String?

    /// The subscreens with a "do it now" call in flight, so only that screen's button is
    /// disabled while it runs.
    private var actingScreens: Set<AutomationScreen> = []

    /// True while a check-in-times commit is in flight, so the rows can disable themselves.
    private(set) var isSavingTimes = false

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?
    private var loadTask: Task<Void, Never>?
    private var hasLoadedOnce = false

    /// Bumped by every settings write and by the start of each screen's load. Each subscreen
    /// checks its own generation, so one screen's stale answer is dropped without stranding the
    /// other screens at loading.
    private var stateGenerations: [AutomationScreen: Int] = [:]

    /// The newest generation across all screens; a write must beat every in-flight load, so it
    /// bumps this counter too.
    private var stateGeneration = 0

    /// Pending time-picker commits, one per field key. A wheel change stores the latest value and
    /// restarts a short timer, so one PUT goes out per burst of wheel turns; every writer is
    /// serialized, so two PUTs never overlap.
    private var pendingTimeCommits: [String: (value: String, ready: Bool, screen: AutomationScreen, apply: @MainActor (String) async -> Void)] = [:]
    private var timeCommitTask: Task<Void, Never>?
    private var writeQueue: Task<Void, Never>?

    /// The routines screen's load task, so a second pull-to-refresh never runs two passes at once.
    private var routinesLoadTask: Task<Void, Never>?
    private var routinesReloadQueued = false

    /// The last server truth and the unconfirmed changes of each writable screen.
    private let pauseStore = SettingsStore<Bool>()
    private let budgetStore = SettingsStore<AutonomyBudget>()
    private let scannerStore = SettingsStore<AutomationScannerSettings>()
    private let briefingsStore = SettingsStore<AutomationBriefingSettings>()
    private let checkinsStore = SettingsStore<AutomationCheckins>()
    private let hoursStore = SettingsStore<AutomationNotificationHours>()

    func setClient(_ client: TaskbotClient?) {
        if let client, let existing = self.client, ObjectIdentifier(client) == ObjectIdentifier(existing) {
            return
        }
        self.client = client
        hasLoadedOnce = false
    }

    /// Cancels the in-flight load and clears the errors, so no cancellation is ever shown as one.
    func cancelLoad() {
        loadTask?.cancel()
        loadTask = nil
        actionErrors = [:]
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
    /// pending commit is never dropped silently. Each commit is serialized by its own writer;
    /// wrapping this loop in another serialized block would deadlock on itself.
    private func drainPendingCommits() async {
        guard !pendingTimeCommits.isEmpty else { return }
        let pending = pendingTimeCommits
        pendingTimeCommits = [:]
        timeCommitTask?.cancel()
        timeCommitTask = nil
        for (_, item) in pending.sorted(by: { $0.key < $1.key }) {
            guard !Task.isCancelled else { return }
            guard item.ready else {
                actionErrors[item.screen] = "Wait for the screen to finish loading before changing a time."
                continue
            }
            await item.apply(item.value)
        }
    }

    // MARK: - errors and in-flight state

    /// The message of the last failed call on one subscreen; nil when it has none.
    func actionError(for screen: AutomationScreen) -> String? {
        actionErrors[screen]
    }

    /// Clears one subscreen's error, so leaving and re-entering a screen hides a stale one.
    func clearActionError(for screen: AutomationScreen) {
        actionErrors[screen] = nil
    }

    /// True while the subscreen's own "do it now" call is in flight.
    func isActing(_ screen: AutomationScreen) -> Bool {
        actingScreens.contains(screen)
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

    /// One load pass: pending writes finish first, then a fresh generation is captured and every
    /// subscreen loads under it. A write that starts during the pass bumps its own screen's
    /// generation too, so that screen's stale answer is dropped while the others still apply.
    private func reload(reset: Bool) async {
        guard client != nil else { return }
        guard !Task.isCancelled else { return }
        await writeQueue?.value
        guard !Task.isCancelled else { return }
        stateGeneration += 1
        let generation = stateGeneration
        for screen in AutomationScreen.allCases {
            stateGenerations[screen] = max(stateGenerations[screen, default: 0], generation)
        }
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
            pauseStore.reset()
            budgetStore.reset()
            scannerStore.reset()
            briefingsStore.reset()
            checkinsStore.reset()
            hoursStore.reset()
        }
        await loadPause(generation: generation)
        await loadActivity(generation: generation)
        await loadBudget(generation: generation)
        await loadScanner(generation: generation)
        await loadBriefings(generation: generation)
        await loadCheckins(generation: generation)
        await loadHours(generation: generation)
        await loadPermissions(generation: generation)
        await loadRoutines(generation: generation)
        hasLoadedOnce = true
    }

    private func loadPause(generation: Int) async {
        guard let client else { return }
        do {
            let value = try await client.autonomy().paused
            guard generation == stateGenerations[.pause] else { return }
            pauseStore.confirmed = value
            pauseState = .loaded(value)
            actionErrors[.pause] = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            guard generation == stateGenerations[.pause] else { return }
            pauseState = .failed(Self.errorText(from: error, fallback: "Could not load the pause switch."))
            reportUnauthorized(error)
        }
    }

    private func loadActivity(generation: Int) async {
        guard let client else { return }
        do {
            let value = try await client.autonomyActivity()
            guard generation == stateGenerations[.activity] else { return }
            activityState = .loaded(value)
            actionErrors[.activity] = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            guard generation == stateGenerations[.activity] else { return }
            activityState = .failed(Self.errorText(from: error, fallback: "Could not load the activity."))
            reportUnauthorized(error)
        }
    }

    private func loadBudget(generation: Int) async {
        guard let client else { return }
        do {
            let value = try await client.autonomyBudget()
            guard generation == stateGenerations[.budget] else { return }
            budgetStore.confirmed = value
            budgetState = .loaded(value)
            actionErrors[.budget] = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            guard generation == stateGenerations[.budget] else { return }
            budgetState = .failed(Self.errorText(from: error, fallback: "Could not load the background budget."))
            reportUnauthorized(error)
        }
    }

    private func loadScanner(generation: Int) async {
        guard let client else { return }
        do {
            let value = try await client.scanner()
            guard generation == stateGenerations[.scanner] else { return }
            scannerStore.confirmed = value
            scannerState = .loaded(value)
            actionErrors[.scanner] = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            guard generation == stateGenerations[.scanner] else { return }
            scannerState = .failed(Self.errorText(from: error, fallback: "Could not load the scan settings."))
            reportUnauthorized(error)
        }
    }

    private func loadBriefings(generation: Int) async {
        guard let client else { return }
        do {
            let value = try await client.briefings()
            guard generation == stateGenerations[.briefings] else { return }
            briefingsStore.confirmed = value
            briefingsState = .loaded(value)
            actionErrors[.briefings] = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            guard generation == stateGenerations[.briefings] else { return }
            briefingsState = .failed(Self.errorText(from: error, fallback: "Could not load the briefings."))
            reportUnauthorized(error)
        }
    }

    private func loadCheckins(generation: Int) async {
        guard let client else { return }
        do {
            let value = try await client.checkins()
            guard generation == stateGenerations[.checkins] else { return }
            checkinsStore.confirmed = value
            checkinsState = .loaded(value)
            actionErrors[.checkins] = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            guard generation == stateGenerations[.checkins] else { return }
            checkinsState = .failed(Self.errorText(from: error, fallback: "Could not load the check-ins."))
            reportUnauthorized(error)
        }
    }

    private func loadHours(generation: Int) async {
        guard let client else { return }
        do {
            let value = try await client.notificationHours()
            guard generation == stateGenerations[.notificationHours] else { return }
            hoursStore.confirmed = value
            hoursState = .loaded(value)
            actionErrors[.notificationHours] = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            guard generation == stateGenerations[.notificationHours] else { return }
            hoursState = .failed(Self.errorText(from: error, fallback: "Could not load the notification hours."))
            reportUnauthorized(error)
        }
    }

    private func loadPermissions(generation: Int) async {
        guard let client else { return }
        do {
            let value = try await client.permissions()
            guard generation == stateGenerations[.permissions] else { return }
            permissionsState = .loaded(value)
            actionErrors[.permissions] = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            guard generation == stateGenerations[.permissions] else { return }
            permissionsState = .failed(Self.errorText(from: error, fallback: "Could not load the permissions."))
            reportUnauthorized(error)
        }
    }

    /// Routines belong to a bot, so every bot is listed and their routines gathered one after
    /// another: one call per bot keeps the server quiet. One bot's routines failing does not
    /// hide the others: the failing bot is skipped and the screen says so; an unauthorized call
    /// fails the whole screen. The load note survives a later successful pass, so the user still
    /// sees which bot could not be loaded until something else replaces it.
    private func loadRoutines(generation: Int) async {
        guard let client else { return }
        var rows: [AutomationRoutineRow] = []
        var failedBot: String?
        do {
            let bots = try await client.bots().bots
            for bot in bots {
                guard !Task.isCancelled else { return }
                do {
                    let found = try await client.routines(botId: bot.id)
                    rows.append(contentsOf: found.map { AutomationRoutineRow(botId: bot.id, botName: bot.name, routine: $0) })
                } catch is CancellationError {
                    return
                } catch {
                    if Task.isCancelled { return }
                    if case TaskbotError.unauthorized = error {
                        guard generation == stateGenerations[.routines] else { return }
                        routinesState = .failed(Self.errorText(from: error, fallback: "Could not load the routines."))
                        reportUnauthorized(error)
                        return
                    }
                    failedBot = bot.name
                }
            }
            guard generation == stateGenerations[.routines] else { return }
            routinesState = .loaded(rows)
            if let failedBot {
                routinesLoadNote = "Could not load the routines for \(failedBot)."
            } else {
                routinesLoadNote = nil
            }
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            guard generation == stateGenerations[.routines] else { return }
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
    /// once the wheel has been still for a moment. The debounce task only waits; it hands the
    /// picked values to a separate apply task, so cancelling the timer (a newer pick, or a
    /// reload draining the queue) can never drop a value that was already chosen.
    func commitTimeLater(key: String, value: String, ready: Bool, screen: AutomationScreen, apply: @escaping @MainActor (String) async -> Void) {
        pendingTimeCommits[key] = (value, ready, screen, apply)
        timeCommitTask?.cancel()
        timeCommitTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(700))
            guard !Task.isCancelled, let self else { return }
            self.startPendingCommits()
        }
    }

    /// Takes every pending commit out of the map and applies them one after another. Each apply
    /// runs through `serialized`, so two commits never overlap; a cancelled or replaced timer
    /// cannot drop a value, because the values live in `pendingTimeCommits` until they are taken.
    private func startPendingCommits() {
        guard !pendingTimeCommits.isEmpty else { return }
        let pending = pendingTimeCommits
        pendingTimeCommits = [:]
        Task { [weak self] in
            guard let self else { return }
            for (_, item) in pending.sorted(by: { $0.key < $1.key }) {
                guard !Task.isCancelled else { return }
                guard item.ready else {
                    self.actionErrors[item.screen] = "Wait for the screen to finish loading before changing a time."
                    continue
                }
                await item.apply(item.value)
            }
        }
    }

    /// Runs one write after any earlier one finished, so two PUTs never overlap. Every write
    /// bumps the generation first — both the global counter and the screen's own — so a load
    /// that started earlier stops before it overwrites the result with a stale answer, and a
    /// load still waiting on the queue captures its generation after the write has already
    /// bumped the counter.
    private func serialized(_ body: @escaping @MainActor () async -> Void, screen: AutomationScreen? = nil) async {
        let previous = writeQueue
        let task = Task { [weak self] in
            _ = await previous?.value
            guard let self, !Task.isCancelled else { return }
            self.stateGeneration += 1
            if let screen { self.stateGenerations[screen] = max(self.stateGenerations[screen, default: 0], self.stateGeneration) }
            await body()
        }
        writeQueue = task
        await task.value
    }

    /// Runs one settings write end to end: the change shows at once, the call goes out behind
    /// any earlier write, and the screen ends on the server's answer. When the call fails the
    /// screen goes back to the last confirmed value with the changes still in flight reapplied,
    /// and the failure shows on this screen only.
    private func runWrite<V>(
        _ store: SettingsStore<V>,
        screen: AutomationScreen,
        patch: @escaping (V) -> V,
        message: String,
        request: @escaping @MainActor (TaskbotClient) async throws -> V,
        loadedValue: @MainActor () -> V?,
        setState: @escaping @MainActor (AutomationLoadState<V>) -> Void
    ) async {
        guard client != nil, let current = loadedValue() else { return }
        stateGeneration += 1
        stateGenerations[screen] = max(stateGenerations[screen, default: 0], stateGeneration)
        let id = store.begin(patch)
        setState(.loaded(store.optimistic(from: current)))
        await serialized({
            guard let client = self.client else {
                setState(.loaded(store.fail(id, fallback: current)))
                return
            }
            do {
                let answer = try await request(client)
                setState(.loaded(store.succeed(id, answer: answer)))
                self.actionErrors[screen] = nil
            } catch is CancellationError {
                setState(.loaded(store.fail(id, fallback: current)))
            } catch {
                setState(.loaded(store.fail(id, fallback: current)))
                if Task.isCancelled { return }
                self.actionErrors[screen] = Self.errorText(from: error, fallback: message)
                self.reportUnauthorized(error)
            }
        }, screen: screen)
    }

    // MARK: - autonomy

    func setPaused(_ paused: Bool) async {
        await runWrite(
            pauseStore,
            screen: .pause,
            patch: { _ in paused },
            message: "Could not change the pause switch.",
            request: { try await $0.setAutonomyPaused(paused: paused).paused },
            loadedValue: { self.isPaused },
            setState: { self.pauseState = $0 }
        )
    }

    // MARK: - background budget

    /// Saves the daily cap. `perDay` must already be a whole number in 0..10000: the screen never
    /// hands over an empty or non-numeric value, and 0 stops background work.
    func setBudget(perDay: Int) async {
        guard (0...10000).contains(perDay) else {
            actionErrors[.budget] = "Enter a number of background turns from 0 to 10000."
            return
        }
        await runWrite(
            budgetStore,
            screen: .budget,
            patch: { AutonomyBudget(perDay: perDay, usedToday: $0.usedToday) },
            message: "Could not save the background budget.",
            request: { try await $0.setAutonomyBudget(perDay: perDay) },
            loadedValue: { self.budget },
            setState: { self.budgetState = $0 }
        )
    }

    // MARK: - scanner

    func setScannerEnabled(_ enabled: Bool) async {
        await runWrite(
            scannerStore,
            screen: .scanner,
            patch: { AutomationScannerSettings(enabled: enabled, intervalMin: $0.intervalMin) },
            message: "Could not change the scan settings.",
            request: { try await $0.updateScanner(enabled: enabled) },
            loadedValue: { self.scanner },
            setState: { self.scannerState = $0 }
        )
    }

    func setScannerInterval(intervalMin: Int) async {
        guard (15...1440).contains(intervalMin) else {
            actionErrors[.scanner] = "Enter a scan interval from 15 to 1440 minutes."
            return
        }
        await runWrite(
            scannerStore,
            screen: .scanner,
            patch: { AutomationScannerSettings(enabled: $0.enabled, intervalMin: intervalMin) },
            message: "Could not save the scan interval.",
            request: { try await $0.updateScanner(intervalMin: intervalMin) },
            loadedValue: { self.scanner },
            setState: { self.scannerState = $0 }
        )
    }

    func scanNow() async {
        guard let client, case .loaded = scannerState else { return }
        actingScreens.insert(.scanner)
        defer { actingScreens.remove(.scanner) }
        do {
            let result = try await client.scanNow()
            scanNote = result.started
                ? "Started. Taskbot is looking across your connected apps."
                : "Nothing started. Taskbot is paused, busy, or has no connected apps."
            actionErrors[.scanner] = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionErrors[.scanner] = Self.errorText(from: error, fallback: "Could not start the scan.")
            reportUnauthorized(error)
        }
    }

    // MARK: - briefings

    func updateBriefings(morningEnabled: Bool? = nil, morningTime: String? = nil, eveningEnabled: Bool? = nil, eveningTime: String? = nil, weeklyEnabled: Bool? = nil, weeklyDay: Int? = nil, weeklyTime: String? = nil, prepEnabled: Bool? = nil, prepLeadMin: Int? = nil, conflictsEnabled: Bool? = nil, followupEnabled: Bool? = nil, timezone: String? = nil) async {
        await runWrite(
            briefingsStore,
            screen: .briefings,
            patch: { current in
                AutomationBriefingSettings(
                    morningEnabled: morningEnabled ?? current.morningEnabled,
                    morningTime: morningTime ?? current.morningTime,
                    eveningEnabled: eveningEnabled ?? current.eveningEnabled,
                    eveningTime: eveningTime ?? current.eveningTime,
                    weeklyEnabled: weeklyEnabled ?? current.weeklyEnabled,
                    weeklyDay: weeklyDay ?? current.weeklyDay,
                    weeklyTime: weeklyTime ?? current.weeklyTime,
                    prepEnabled: prepEnabled ?? current.prepEnabled,
                    prepLeadMin: prepLeadMin ?? current.prepLeadMin,
                    conflictsEnabled: conflictsEnabled ?? current.conflictsEnabled,
                    followupEnabled: followupEnabled ?? current.followupEnabled,
                    timezone: timezone ?? current.timezone
                )
            },
            message: "Could not save the briefings.",
            request: {
                try await $0.updateBriefings(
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
            },
            loadedValue: { self.briefings },
            setState: { self.briefingsState = $0 }
        )
    }

    func useDeviceTimezoneForBriefings() async {
        await updateBriefings(timezone: AutomationShared.deviceTimezone)
    }

    // MARK: - check-ins

    func setCheckinsEnabled(_ enabled: Bool) async {
        let current = checkins
        let firstSaveZone = current.flatMap { AutomationShared.firstSaveTimezone(current: $0.timezone) }
        await runWrite(
            checkinsStore,
            screen: .checkins,
            patch: { AutomationCheckins(enabled: enabled, times: $0.times, timezone: firstSaveZone ?? $0.timezone) },
            message: "Could not change the check-ins.",
            request: { try await $0.updateCheckins(enabled: enabled, times: current?.times, timezone: firstSaveZone ?? current?.timezone) },
            loadedValue: { self.checkins },
            setState: { self.checkinsState = $0 }
        )
    }

    /// Saves the whole list of times; the server drops times that are not `HH:MM` and keeps six.
    /// Serialized through the write queue so two quick removals never interleave and bring a
    /// removed time back. While the server still shows the placeholder timezone, the first save
    /// also saves the phone's own timezone.
    func setCheckinTimes(_ times: [String]) async {
        isSavingTimes = true
        let current = checkins
        let firstSaveZone = current.flatMap { AutomationShared.firstSaveTimezone(current: $0.timezone) }
        await runWrite(
            checkinsStore,
            screen: .checkins,
            patch: { AutomationCheckins(enabled: $0.enabled, times: times, timezone: firstSaveZone ?? $0.timezone) },
            message: "Could not save the check-in times.",
            request: { try await $0.updateCheckins(enabled: current?.enabled, times: times, timezone: firstSaveZone ?? current?.timezone) },
            loadedValue: { self.checkins },
            setState: { self.checkinsState = $0 }
        )
        isSavingTimes = false
    }

    func useDeviceTimezoneForCheckins() async {
        await runWrite(
            checkinsStore,
            screen: .checkins,
            patch: { AutomationCheckins(enabled: $0.enabled, times: $0.times, timezone: AutomationShared.deviceTimezone) },
            message: "Could not change the check-in timezone.",
            request: { try await $0.updateCheckins(timezone: AutomationShared.deviceTimezone) },
            loadedValue: { self.checkins },
            setState: { self.checkinsState = $0 }
        )
    }

    func checkInNow() async {
        guard let client, case .loaded = checkinsState else { return }
        actingScreens.insert(.checkins)
        defer { actingScreens.remove(.checkins) }
        do {
            try await client.checkInNow()
            checkinNote = "Check-in sent."
            actionErrors[.checkins] = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionErrors[.checkins] = Self.errorText(from: error, fallback: "Could not check in now.")
            reportUnauthorized(error)
        }
    }

    // MARK: - notification hours

    /// The notification hours only mean something once a row exists: the server treats a missing
    /// row as "no restriction", so the first edit is what saves one — and while the server still
    /// shows the placeholder timezone, that first edit also saves the phone's own timezone.
    func setNotificationHours(workStart: String? = nil, workEnd: String? = nil) async {
        let current = hours
        let firstSaveZone = current.flatMap { AutomationShared.firstSaveTimezone(current: $0.timezone) }
        await runWrite(
            hoursStore,
            screen: .notificationHours,
            patch: {
                AutomationNotificationHours(
                    workStart: workStart ?? $0.workStart,
                    workEnd: workEnd ?? $0.workEnd,
                    timezone: firstSaveZone ?? $0.timezone
                )
            },
            message: "Could not save the notification hours.",
            request: {
                try await $0.updateNotificationHours(
                    workStart: workStart ?? current?.workStart,
                    workEnd: workEnd ?? current?.workEnd,
                    timezone: firstSaveZone ?? current?.timezone
                )
            },
            loadedValue: { self.hours },
            setState: { self.hoursState = $0 }
        )
    }

    func useDeviceTimezoneForNotificationHours() async {
        await runWrite(
            hoursStore,
            screen: .notificationHours,
            patch: { AutomationNotificationHours(workStart: $0.workStart, workEnd: $0.workEnd, timezone: AutomationShared.deviceTimezone) },
            message: "Could not change the timezone.",
            request: { try await $0.updateNotificationHours(timezone: AutomationShared.deviceTimezone) },
            loadedValue: { self.hours },
            setState: { self.hoursState = $0 }
        )
    }

    // MARK: - routines

    /// Turns a routine on can answer 409 when the bot is at its routine limit; the row then
    /// reloads and the switch shows the server's state again. The write bumps the routines
    /// generation, so a load that started before it cannot overwrite the newer row.
    func setRoutineEnabled(_ row: AutomationRoutineRow, enabled: Bool) async {
        guard client != nil, case .loaded = routinesState else { return }
        markBusy(row.id, busy: true)
        await serialized({
            guard let client = self.client else {
                self.markBusy(row.id, busy: false)
                return
            }
            do {
                let routine = try await client.setRoutineEnabled(id: row.id, enabled: enabled)
                self.replaceRoutine(routine)
                self.actionErrors[.routines] = nil
            } catch is CancellationError {
                self.markBusy(row.id, busy: false)
            } catch {
                self.markBusy(row.id, busy: false)
                if Task.isCancelled { return }
                self.actionErrors[.routines] = Self.errorText(from: error, fallback: "Could not change the routine.")
                self.reportUnauthorized(error)
            }
        }, screen: .routines)
    }

    /// Runs a routine now. The row reloads afterwards so its next-run time is the server's; the
    /// reload runs after the write queue is empty, so it can never wait on its own write. A run
    /// failure stays on screen: the following reload must not wipe it.
    func runRoutine(_ row: AutomationRoutineRow) async {
        guard client != nil, case .loaded = routinesState else { return }
        markBusy(row.id, busy: true)
        var failedMessage: String?
        await serialized({
            guard let client = self.client else {
                self.markBusy(row.id, busy: false)
                return
            }
            do {
                _ = try await client.runRoutine(id: row.id)
                self.actionErrors[.routines] = nil
            } catch is CancellationError {
                self.markBusy(row.id, busy: false)
            } catch {
                self.markBusy(row.id, busy: false)
                if Task.isCancelled { return }
                failedMessage = Self.errorText(from: error, fallback: "Could not run the routine.")
                self.actionErrors[.routines] = failedMessage
                self.reportUnauthorized(error)
            }
        }, screen: .routines)
        await reloadRoutines()
        if let failedMessage {
            actionErrors[.routines] = failedMessage
        }
    }

    func deleteRoutine(_ row: AutomationRoutineRow) async {
        guard client != nil, case .loaded = routinesState else { return }
        await serialized({
            guard let client = self.client else { return }
            do {
                _ = try await client.deleteRoutine(id: row.id)
                if case .loaded(let rows) = self.routinesState {
                    self.routinesState = .loaded(rows.filter { $0.id != row.id })
                }
                self.actionErrors[.routines] = nil
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
                self.actionErrors[.routines] = Self.errorText(from: error, fallback: "Could not delete the routine.")
                self.reportUnauthorized(error)
            }
        }, screen: .routines)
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

    /// Reloads the routines alone, for the row list's own pull-to-refresh: pending writes finish
    /// first and the load carries a fresh generation, so it can never show a stale row. A second
    /// call while one runs is coalesced into one more pass after it finishes.
    func reloadRoutines() async {
        guard client != nil else { return }
        guard routinesLoadTask == nil else {
            routinesReloadQueued = true
            return
        }
        let task: Task<Void, Never> = Task { [weak self] in
            guard let self else { return }
            repeat {
                self.routinesReloadQueued = false
                await self.writeQueue?.value
                guard !Task.isCancelled else { return }
                self.stateGeneration += 1
                self.stateGenerations[.routines] = max(self.stateGenerations[.routines, default: 0], self.stateGeneration)
                await self.loadRoutines(generation: self.stateGeneration)
            } while self.routinesReloadQueued && !Task.isCancelled
        }
        routinesLoadTask = task
        _ = await task.result
        if routinesLoadTask == task { routinesLoadTask = nil }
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