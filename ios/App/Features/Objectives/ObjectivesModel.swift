import Foundation
import Observation
import TaskbotKit

/// Which group of commitments a row belongs to.
enum ObjectivesCommitmentGroup: Hashable {
    case proposed
    case owe
    case owed
}

/// Which group of delegations a row belongs to.
enum ObjectivesDelegationGroup: Hashable {
    case review
    case inProgress
    case finished
}

/// A commitment grouped for display, with its group key.
struct CommitmentRowItem: Identifiable {
    let commitment: Commitment
    let group: ObjectivesCommitmentGroup
    var id: String { commitment.id }
}

/// A delegation grouped for display, with its group key.
struct DelegationRowItem: Identifiable {
    let delegation: Delegation
    let group: ObjectivesDelegationGroup
    var id: String { delegation.id }
}

/// Display helpers shared by the rows: status labels, tone, grouping rules. The grouping mirrors
/// the web's ObjectivesSection and DelegationsSection.
enum ObjectivesDisplay {
    static func objectiveStatusLabel(_ status: ObjectiveStatus) -> String {
        switch status {
        case .active: return "Active"
        case .waiting: return "Waiting"
        case .blocked: return "Blocked"
        case .verifying: return "Verifying"
        case .paused: return "Paused"
        case .done: return "Done"
        case .canceled: return "Canceled"
        case .unknown: return "Unknown"
        }
    }

    static func objectiveStatusTone(_ status: ObjectiveStatus) -> PillTone {
        switch status {
        case .active: return .link
        case .waiting: return .neutral
        case .blocked: return .danger
        case .verifying: return .urgent
        case .paused: return .neutral
        case .done: return .ready
        case .canceled, .unknown: return .neutral
        }
    }

    static func delegationStatusLabel(_ status: DelegationStatus) -> String {
        switch status {
        case .waiting: return "Waiting"
        case .running: return "Running"
        case .review: return "Needs review"
        case .accepted: return "Accepted"
        case .rejected: return "Rejected"
        case .failed: return "Failed"
        case .unknown: return "Unknown"
        }
    }

    static func delegationStatusTone(_ status: DelegationStatus) -> PillTone {
        switch status {
        case .running, .waiting: return .link
        case .review: return .urgent
        case .accepted: return .ready
        case .failed, .rejected: return .danger
        case .unknown: return .neutral
        }
    }

    static func executorLabel(_ executor: DelegationExecutor) -> String {
        switch executor {
        case .subagent: return "Subagent"
        case .claudeCode: return "Claude Code"
        case .codex: return "Codex"
        case .unknown: return "Unknown agent"
        }
    }

    /// The commitments grouped like the web: proposed (Waiting for you), open by_user (You owe),
    /// open to_user (Owed to you); done and dropped are hidden. Newest `createdAt` first per group.
    static func commitmentGroups(from commitments: [Commitment]) -> (proposed: [Commitment], owe: [Commitment], owed: [Commitment]) {
        var proposed: [Commitment] = []
        var owe: [Commitment] = []
        var owed: [Commitment] = []
        for commitment in commitments {
            switch (commitment.direction, commitment.status) {
            case (_, .unknown):
                continue
            case (_, .proposed):
                proposed.append(commitment)
            case (.byUser, .open):
                owe.append(commitment)
            case (.toUser, .open):
                owed.append(commitment)
            default:
                continue
            }
        }
        proposed.sort { $0.createdAt > $1.createdAt }
        owe.sort { $0.createdAt > $1.createdAt }
        owed.sort { $0.createdAt > $1.createdAt }
        return (proposed, owe, owed)
    }

    /// The delegations grouped like the web: review, in progress (waiting, running), and the
    /// latest 10 finished (accepted, rejected, failed) by `updatedAt`.
    static func delegationGroups(from delegations: [Delegation]) -> (review: [Delegation], inProgress: [Delegation], finished: [Delegation]) {
        let review = delegations.filter { $0.status == .review }
        let inProgress = delegations.filter { $0.status == .waiting || $0.status == .running }
        let finished = delegations
            .filter { $0.status == .accepted || $0.status == .rejected || $0.status == .failed }
            .sorted { $0.updatedAt > $1.updatedAt }
            .prefix(10)
        return (review, inProgress, Array(finished))
    }

    /// "Next today 8:00 AM"-style label for `nextCheckAt`, like the web's nextRunLabel.
    static func nextRunLabel(_ milliseconds: Int) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(milliseconds) / 1000)
        let calendar = Calendar.current
        let timeFormatter = DateFormatter()
        timeFormatter.timeStyle = .short
        timeFormatter.dateStyle = .none
        let time = timeFormatter.string(from: date)
        let dayFormatter = DateFormatter()
        dayFormatter.locale = Locale(identifier: "en_US_POSIX")
        if calendar.isDateInToday(date) {
            return "Next today \(time)"
        }
        if calendar.isDateInTomorrow(date) {
            return "Next tomorrow \(time)"
        }
        dayFormatter.dateFormat = "EEE"
        return "Next \(dayFormatter.string(from: date)) \(time)"
    }

    /// The open objectives (not done or canceled), newest `updatedAt` first.
    static func openObjectives(from objectives: [Objective]) -> [Objective] {
        objectives
            .filter { $0.status != .done && $0.status != .canceled }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    /// The finished objectives (done or canceled), newest `updatedAt` first.
    static func finishedObjectives(from objectives: [Objective]) -> [Objective] {
        objectives
            .filter { $0.status == .done || $0.status == .canceled }
            .sorted { $0.updatedAt > $1.updatedAt }
    }
}

/// The Objectives screen state: objectives, commitments and delegations, their actions, the
/// reload loop for active delegations, and the error mapping. Follows `TasksModel`.
@MainActor
@Observable
final class ObjectivesModel {
    private(set) var objectives: [Objective] = []
    private(set) var commitments: [Commitment] = []
    private(set) var delegations: [Delegation] = []
    private(set) var isLoading = false
    private(set) var hasLoaded = false

    /// Whether each list has ever loaded successfully; no empty state before the first load.
    private(set) var didLoadObjectives = false
    private(set) var didLoadCommitments = false
    private(set) var didLoadDelegations = false

    /// A load error per list, shown separately so one failing GET does not block the others.
    private(set) var objectivesError: String?
    private(set) var commitmentsError: String?
    private(set) var delegationsError: String?

    /// Whether the view is on screen; polling never restarts after it disappears.
    var isVisible = false

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?
    private var pollTask: Task<Void, Never>?

    /// Bumped on every reload so overlapping reloads drop stale results.
    private var generation = 0

    /// Bumped on every delegation-only poll; separate from `generation` so a poll never
    /// discards a concurrent full reload.
    private var delegationGeneration = 0

    // MARK: - client

    func setClient(_ client: TaskbotClient?) {
        self.client = client
    }

    // MARK: - loading and polling

    func reload() async {
        guard let client else { return }
        generation += 1
        let myGeneration = generation
        isLoading = true
        defer {
            if generation == myGeneration {
                isLoading = false
                hasLoaded = true
            }
        }
        do {
            async let objectives = client.objectives()
            async let commitments = client.commitments()
            async let delegations = client.delegations()
            do {
                let value = try await objectives
                if generation == myGeneration {
                    self.objectives = value
                    didLoadObjectives = true
                    objectivesError = nil
                }
            } catch {
                reportLoadFailure(error, generation: myGeneration, fallback: "Could not load objectives.", setter: { [weak self] message in self?.objectivesError = message })
            }
            do {
                let value = try await commitments
                if generation == myGeneration {
                    self.commitments = value
                    didLoadCommitments = true
                    commitmentsError = nil
                }
            } catch {
                reportLoadFailure(error, generation: myGeneration, fallback: "Could not load commitments.", setter: { [weak self] message in self?.commitmentsError = message })
            }
            do {
                let value = try await delegations
                if generation == myGeneration {
                    self.delegations = value
                    didLoadDelegations = true
                    delegationsError = nil
                }
            } catch {
                reportLoadFailure(error, generation: myGeneration, fallback: "Could not load delegated work.", setter: { [weak self] message in self?.delegationsError = message })
            }
        }
        startPollingIfNeeded()
    }

    private func reportLoadFailure(_ error: Error, generation: Int, fallback: String, setter: @escaping @MainActor (String) -> Void) {
        if Task.isCancelled { return }
        handleUnauthorizedIfNeeded(error)
        guard self.generation == generation else { return }
        setter(Self.errorMessage(from: error, fallback: fallback))
    }

    /// Hands a `TaskbotError.unauthorized` to the session; every other error is shown as-is.
    func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }

    /// Polls every 15 s while any delegation is waiting or running; stops when they settle or the
    /// view disappears. The poll reloads the delegations list only, not all three lists.
    private func startPollingIfNeeded() {
        guard isVisible, pollTask == nil, delegations.contains(where: { $0.status == .waiting || $0.status == .running }) else { return }
        pollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(15))
                } catch {
                    return
                }
                if Task.isCancelled { return }
                guard let self, self.isVisible else { return }
                await self.reloadDelegations()
                if !self.delegations.contains(where: { $0.status == .waiting || $0.status == .running }) {
                    self.pollTask = nil
                    return
                }
            }
        }
    }

    /// Refreshes the delegations list only, guarded by its own counter so a stale reply is
    /// dropped without discarding a concurrent full reload; used by the poll so objectives and
    /// commitments are not re-fetched every 15 s.
    func reloadDelegations() async {
        guard let client else { return }
        delegationGeneration += 1
        let myGeneration = delegationGeneration
        do {
            let value = try await client.delegations()
            if delegationGeneration == myGeneration {
                self.delegations = value
                didLoadDelegations = true
                delegationsError = nil
            }
        } catch {
            if Task.isCancelled { return }
            handleUnauthorizedIfNeeded(error)
            guard delegationGeneration == myGeneration else { return }
            delegationsError = Self.errorMessage(from: error, fallback: "Could not load delegated work.")
        }
    }

    func stopPolling() {
        isVisible = false
        pollTask?.cancel()
        pollTask = nil
    }

    // MARK: - actions

    private func requireClient() throws -> TaskbotClient {
        guard let client else { throw TaskbotError.transport("Not signed in.") }
        return client
    }

    func pauseObjective(_ objective: Objective) async throws {
        let client = try requireClient()
        _ = try await client.setObjectiveStatus(id: objective.id, status: .paused)
        await reload()
    }

    func resumeObjective(_ objective: Objective) async throws {
        let client = try requireClient()
        _ = try await client.setObjectiveStatus(id: objective.id, status: .active)
        await reload()
    }

    func cancelObjective(_ objective: Objective) async throws {
        let client = try requireClient()
        _ = try await client.setObjectiveStatus(id: objective.id, status: .canceled)
        await reload()
    }

    func deleteObjective(_ objective: Objective) async throws {
        let client = try requireClient()
        try await client.deleteObjective(id: objective.id)
        objectives.removeAll { $0.id == objective.id }
    }

    func trackCommitment(_ commitment: Commitment) async throws {
        let client = try requireClient()
        _ = try await client.setCommitmentStatus(id: commitment.id, status: .open)
        await reload()
    }

    func discardCommitment(_ commitment: Commitment) async throws {
        let client = try requireClient()
        try await client.deleteCommitment(id: commitment.id)
        commitments.removeAll { $0.id == commitment.id }
    }

    func completeCommitment(_ commitment: Commitment) async throws {
        let client = try requireClient()
        _ = try await client.setCommitmentStatus(id: commitment.id, status: .done)
        await reload()
    }

    func dropCommitment(_ commitment: Commitment) async throws {
        let client = try requireClient()
        _ = try await client.setCommitmentStatus(id: commitment.id, status: .dropped)
        await reload()
    }

    func addCommitment(direction: CommitmentDirection, counterparty: String, summary: String, dueAt: Int?) async throws {
        let client = try requireClient()
        _ = try await client.createCommitment(direction: direction, counterparty: counterparty, summary: summary, dueAt: dueAt)
        await reload()
    }

    func acceptDelegation(_ delegation: Delegation) async throws {
        let client = try requireClient()
        _ = try await client.acceptDelegation(id: delegation.id)
        await reload()
    }

    func rejectDelegation(_ delegation: Delegation) async throws {
        let client = try requireClient()
        _ = try await client.rejectDelegation(id: delegation.id)
        await reload()
    }

    func cancelDelegation(_ delegation: Delegation) async throws {
        let client = try requireClient()
        _ = try await client.cancelDelegation(id: delegation.id)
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