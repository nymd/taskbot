import SwiftUI
import TaskbotKit

/// The Objectives tab: objectives, commitments and delegated work in one scrollable list.
/// The shell wraps this in a `NavigationStack`, so no stack is added here.
struct ObjectivesRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = ObjectivesModel()
    @State private var actionError: String?
    @State private var isBusy = false
    @State private var showFinished = false
    @State private var expandedObjectiveIDs: Set<String> = []
    @State private var expandedDelegationIDs: Set<String> = []
    @State private var showAddCommitment = false

    @State private var cancelObjectiveTarget: Objective?
    @State private var deleteObjectiveTarget: Objective?
    @State private var discardCommitmentTarget: Commitment?
    @State private var dropCommitmentTarget: Commitment?
    @State private var cancelDelegationTarget: Delegation?

    private var openObjectives: [Objective] {
        ObjectivesDisplay.openObjectives(from: model.objectives)
    }

    private var finishedObjectives: [Objective] {
        ObjectivesDisplay.finishedObjectives(from: model.objectives)
    }

    private var proposedCommitments: [Commitment] {
        ObjectivesDisplay.commitmentGroups(from: model.commitments).proposed
    }

    private var oweCommitments: [Commitment] {
        ObjectivesDisplay.commitmentGroups(from: model.commitments).owe
    }

    private var owedCommitments: [Commitment] {
        ObjectivesDisplay.commitmentGroups(from: model.commitments).owed
    }

    private var reviewDelegations: [Delegation] {
        ObjectivesDisplay.delegationGroups(from: model.delegations).review
    }

    private var inProgressDelegations: [Delegation] {
        ObjectivesDisplay.delegationGroups(from: model.delegations).inProgress
    }

    private var finishedDelegations: [Delegation] {
        ObjectivesDisplay.delegationGroups(from: model.delegations).finished
    }

    private var isLoadingFirst: Bool {
        !model.hasLoaded
    }

    var body: some View {
        Group {
            if isLoadingFirst {
                ProgressView("Loading…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                list
            }
        }
        .navigationTitle("Objectives")
        .background(Theme.background)
        .task {
            model.isVisible = true
            await connect()
            await listenForEvents()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await connect() }
            }
        }
        .onAppear {
            model.isVisible = true
        }
        .onDisappear {
            model.stopPolling()
        }
        .refreshable {
            actionError = nil
            await model.reload()
        }
        .alert("Could not complete that action.", isPresented: Binding(get: { actionError != nil }, set: { if !$0 { actionError = nil } })) {
            Button("OK", role: .cancel) { actionError = nil }
        } message: {
            Text(actionError ?? "")
        }
        .sheet(isPresented: $showAddCommitment) {
            ObjectivesAddCommitmentSheet(model: model) {
                showAddCommitment = false
            }
        }
        .confirmationDialog(
            "Cancel this objective?",
            isPresented: Binding(get: { cancelObjectiveTarget != nil }, set: { if !$0 { cancelObjectiveTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Cancel objective", role: .destructive) {
                if let objective = cancelObjectiveTarget {
                    cancelObjectiveTarget = nil
                    run("Could not cancel the objective.") { try await model.cancelObjective(objective) }
                }
            }
            .disabled(isBusy)
            Button("Keep it", role: .cancel) { cancelObjectiveTarget = nil }
        } message: {
            if let objective = cancelObjectiveTarget { Text(objective.title) }
        }
        .confirmationDialog(
            "Delete this objective?",
            isPresented: Binding(get: { deleteObjectiveTarget != nil }, set: { if !$0 { deleteObjectiveTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                if let objective = deleteObjectiveTarget {
                    deleteObjectiveTarget = nil
                    run("Could not delete the objective.") { try await model.deleteObjective(objective) }
                }
            }
            .disabled(isBusy)
            Button("Keep it", role: .cancel) { deleteObjectiveTarget = nil }
        } message: {
            if let objective = deleteObjectiveTarget { Text(objective.title) }
        }
        .confirmationDialog(
            "Discard this commitment?",
            isPresented: Binding(get: { discardCommitmentTarget != nil }, set: { if !$0 { discardCommitmentTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Discard", role: .destructive) {
                if let commitment = discardCommitmentTarget {
                    discardCommitmentTarget = nil
                    run("Could not discard the commitment.") { try await model.discardCommitment(commitment) }
                }
            }
            .disabled(isBusy)
            Button("Keep it", role: .cancel) { discardCommitmentTarget = nil }
        } message: {
            if let commitment = discardCommitmentTarget { Text(commitment.summary) }
        }
        .confirmationDialog(
            "Drop this commitment?",
            isPresented: Binding(get: { dropCommitmentTarget != nil }, set: { if !$0 { dropCommitmentTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Drop", role: .destructive) {
                if let commitment = dropCommitmentTarget {
                    dropCommitmentTarget = nil
                    run("Could not drop the commitment.") { try await model.dropCommitment(commitment) }
                }
            }
            .disabled(isBusy)
            Button("Keep it", role: .cancel) { dropCommitmentTarget = nil }
        } message: {
            if let commitment = dropCommitmentTarget { Text(commitment.summary) }
        }
        .confirmationDialog(
            "Cancel this delegation?",
            isPresented: Binding(get: { cancelDelegationTarget != nil }, set: { if !$0 { cancelDelegationTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Cancel delegation", role: .destructive) {
                if let delegation = cancelDelegationTarget {
                    cancelDelegationTarget = nil
                    run("Could not cancel the delegation.") { try await model.cancelDelegation(delegation) }
                }
            }
            .disabled(isBusy)
            Button("Keep it", role: .cancel) { cancelDelegationTarget = nil }
        } message: {
            if let delegation = cancelDelegationTarget { Text(delegation.brief) }
        }
    }

    // MARK: - list

    private var list: some View {
        List {
            ObjectivesSectionView(
                openObjectives: openObjectives,
                finishedObjectives: finishedObjectives,
                showFinished: $showFinished,
                expandedObjectiveIDs: $expandedObjectiveIDs,
                didLoad: model.didLoadObjectives,
                error: model.objectivesError,
                isBusy: isBusy,
                onPause: { objective in
                    run("Could not pause the objective.") { try await model.pauseObjective(objective) }
                },
                onResume: { objective in
                    run("Could not resume the objective.") { try await model.resumeObjective(objective) }
                },
                onCancel: { objective in cancelObjectiveTarget = objective },
                onDelete: { objective in deleteObjectiveTarget = objective }
            )
            CommitmentsSectionView(
                proposed: proposedCommitments,
                owe: oweCommitments,
                owed: owedCommitments,
                didLoad: model.didLoadCommitments,
                error: model.commitmentsError,
                isBusy: isBusy,
                onAdd: { showAddCommitment = true },
                onTrack: { commitment in
                    run("Could not track the commitment.") { try await model.trackCommitment(commitment) }
                },
                onDiscard: { commitment in discardCommitmentTarget = commitment },
                onDone: { commitment in
                    run("Could not complete the commitment.") { try await model.completeCommitment(commitment) }
                },
                onDrop: { commitment in dropCommitmentTarget = commitment }
            )
            DelegationsSectionView(
                review: reviewDelegations,
                inProgress: inProgressDelegations,
                finished: finishedDelegations,
                expandedDelegationIDs: $expandedDelegationIDs,
                didLoad: model.didLoadDelegations,
                error: model.delegationsError,
                isBusy: isBusy,
                onAccept: { delegation in
                    run("Could not accept the delegation.") { try await model.acceptDelegation(delegation) }
                },
                onReject: { delegation in
                    run("Could not reject the delegation.") { try await model.rejectDelegation(delegation) }
                },
                onCancel: { delegation in cancelDelegationTarget = delegation }
            )
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
    }

    // MARK: - shared

    private func run(_ fallback: String, _ operation: @escaping @MainActor () async throws -> Void) {
        guard !isBusy else { return }
        isBusy = true
        Task {
            defer { isBusy = false }
            do {
                try await operation()
                actionError = nil
            } catch {
                actionError = ObjectivesModel.errorMessage(from: error, fallback: fallback)
                model.handleUnauthorizedIfNeeded(error)
                if case TaskbotError.unauthorized = error { return }
                await model.reload()
            }
        }
    }


    // MARK: - session

    private func connect() async {
        guard case .signedIn(let client) = session.state else { return }
        model.setClient(client)
        model.onUnauthorized = { session.handleUnauthorized() }
        await model.reload()
    }

    /// Reloads the objectives whenever the server emits an `objectives` event; commitments and
    /// delegations emit no event.
    private func listenForEvents() async {
        for await event in session.events() {
            if event == .objectives {
                await connect()
            }
        }
    }
}

/// The objectives section, including the collapsible finished group.
private struct ObjectivesSectionView: View {
    let openObjectives: [Objective]
    let finishedObjectives: [Objective]
    @Binding var showFinished: Bool
    @Binding var expandedObjectiveIDs: Set<String>
    let didLoad: Bool
    let error: String?
    let isBusy: Bool
    let onPause: @MainActor (Objective) async -> Void
    let onResume: @MainActor (Objective) async -> Void
    let onCancel: (Objective) -> Void
    let onDelete: (Objective) -> Void

    var body: some View {
        Section {
            if let error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
                    .listRowBackground(Color.clear)
            }
            if !didLoad {
                // A list that never loaded shows no empty state.
            } else if openObjectives.isEmpty {
                Text("No open objectives.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                    .listRowBackground(Color.clear)
            } else {
                ForEach(openObjectives, id: \.id) { objective in
                    ObjectivesObjectiveRowView(
                        objective: objective,
                        collapsed: false,
                        isExpanded: expandedObjectiveIDs.contains(objective.id),
                        isBusy: isBusy,
                        onToggleExpanded: toggleExpanded,
                        onPause: onPause,
                        onResume: onResume,
                        onCancel: onCancel,
                        onDelete: onDelete
                    )
                }
            }
            if !finishedObjectives.isEmpty {
                finishedToggleRow
                if showFinished {
                    ForEach(finishedObjectives, id: \.id) { objective in
                        ObjectivesObjectiveRowView(
                            objective: objective,
                            collapsed: true,
                            isExpanded: expandedObjectiveIDs.contains(objective.id),
                            isBusy: isBusy,
                            onToggleExpanded: toggleExpanded,
                            onPause: onPause,
                            onResume: onResume,
                            onCancel: onCancel,
                            onDelete: onDelete
                        )
                    }
                }
            }
        } header: {
            SectionHeader(title: "Objectives", count: openObjectives.count)
        }
    }

    private var finishedToggleRow: some View {
        Button {
            showFinished.toggle()
        } label: {
            Text(showFinished ? "Hide Finished (\(finishedObjectives.count))" : "Show Finished (\(finishedObjectives.count))")
                .font(.subheadline)
                .foregroundStyle(Theme.link)
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.vertical, Spacing.xs)
        }
        .buttonStyle(.plain)
        .listRowBackground(Color.clear)
    }

    private func toggleExpanded(_ id: String) {
        if expandedObjectiveIDs.contains(id) {
            expandedObjectiveIDs.remove(id)
        } else {
            expandedObjectiveIDs.insert(id)
        }
    }
}

/// One objective row: title, status, steps, expandable detail and the pause/resume/cancel/delete
/// actions.
private struct ObjectivesObjectiveRowView: View {
    let objective: Objective
    let collapsed: Bool
    let isExpanded: Bool
    let isBusy: Bool
    let onToggleExpanded: (String) -> Void
    let onPause: @MainActor (Objective) async -> Void
    let onResume: @MainActor (Objective) async -> Void
    let onCancel: (Objective) -> Void
    let onDelete: (Objective) -> Void

    private var doneSteps: Int {
        objective.steps.filter(\.done).count
    }

    private var hasDetail: Bool {
        !objective.detail.isEmpty || !objective.steps.isEmpty || !objective.evidence.isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            ObjectivesObjectiveHeaderView(objective: objective, doneSteps: doneSteps)
            if hasDetail {
                detailButton
                if isExpanded {
                    ObjectivesObjectiveDetailRow(objective: objective)
                }
            }
            actionsRow
        }
        .padding(.vertical, Spacing.xs)
        .listRowBackground(Color.clear)
    }

    private var detailButton: some View {
        Button {
            onToggleExpanded(objective.id)
        } label: {
            Text(isExpanded ? "Hide details" : "Show details")
                .font(.subheadline)
                .foregroundStyle(Theme.link)
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var actionsRow: some View {
        HStack(spacing: Spacing.s) {
            switch objective.status {
            case .active, .waiting, .verifying:
                ObjectivesSmallButtonView(title: "Pause", isBusy: isBusy) {
                    await onPause(objective)
                }
            case .paused, .blocked:
                ObjectivesSmallButtonView(title: "Resume", isBusy: isBusy) {
                    await onResume(objective)
                }
            default:
                EmptyView()
            }
            if objective.status != .done, objective.status != .canceled {
                ObjectivesSmallButtonView(title: "Cancel", isBusy: isBusy) {
                    onCancel(objective)
                }
            }
            ObjectivesSmallButtonView(title: "Delete", isBusy: isBusy) {
                onDelete(objective)
            }
        }
    }
}

private struct ObjectivesObjectiveHeaderView: View {
    let objective: Objective
    let doneSteps: Int

    var body: some View {
        HStack(alignment: .top, spacing: Spacing.s) {
            VStack(alignment: .leading, spacing: Spacing.xs) {
                Text(objective.title)
                    .font(.body.weight(.medium))
                    .foregroundStyle(Theme.textPrimary)
                ObjectivesObjectiveMetaRow(objective: objective, doneSteps: doneSteps)
            }
            Spacer()
        }
    }
}

private struct ObjectivesObjectiveMetaRow: View {
    let objective: Objective
    let doneSteps: Int

    var body: some View {
        HStack(spacing: Spacing.s) {
            StatusPill(text: ObjectivesDisplay.objectiveStatusLabel(objective.status), tone: ObjectivesDisplay.objectiveStatusTone(objective.status))
            if !objective.steps.isEmpty {
                Text("\(doneSteps) / \(objective.steps.count) steps")
                    .font(.caption)
                    .foregroundStyle(Theme.textTertiary)
            }
            if objective.status == .blocked, !objective.blocker.isEmpty {
                Text("Blocked: \(objective.blocker)")
                    .font(.caption)
                    .foregroundStyle(Theme.danger)
            }
            if let nextCheckAt = objective.nextCheckAt {
                Text(ObjectivesDisplay.nextRunLabel(nextCheckAt))
                    .font(.caption)
                    .foregroundStyle(Theme.textTertiary)
            }
        }
    }
}

private struct ObjectivesObjectiveDetailRow: View {
    let objective: Objective

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            if !objective.detail.isEmpty {
                Text(objective.detail)
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
            }
            if !objective.steps.isEmpty {
                ForEach(Array(objective.steps.enumerated()), id: \.offset) { _, step in
                    ObjectivesStepRow(step: step)
                }
            }
            if !objective.evidence.isEmpty {
                ObjectivesEvidenceRow(evidence: objective.evidence)
            }
        }
    }
}

private struct ObjectivesStepRow: View {
    let step: ObjectiveStep

    var body: some View {
        HStack(spacing: Spacing.s) {
            Image(systemName: step.done ? "checkmark.circle.fill" : "circle")
                .font(.caption)
                .foregroundStyle(step.done ? Theme.ready : Theme.textTertiary)
            Text(step.text)
                .font(.subheadline)
                .foregroundStyle(step.done ? Theme.textTertiary : Theme.textSecondary)
                .strikethrough(step.done)
        }
    }
}

private struct ObjectivesEvidenceRow: View {
    let evidence: String

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            Text("Evidence")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.textTertiary)
            Text(evidence)
                .font(.subheadline)
                .foregroundStyle(Theme.textSecondary)
        }
    }
}

/// The commitments section: proposals first, then "You owe" and "Owed to you" rows.
private struct CommitmentsSectionView: View {
    let proposed: [Commitment]
    let owe: [Commitment]
    let owed: [Commitment]
    let didLoad: Bool
    let error: String?
    let isBusy: Bool
    let onAdd: () -> Void
    let onTrack: @MainActor (Commitment) async -> Void
    let onDiscard: (Commitment) -> Void
    let onDone: @MainActor (Commitment) async -> Void
    let onDrop: (Commitment) -> Void

    private var count: Int {
        proposed.count + owe.count + owed.count
    }

    var body: some View {
        Section {
            if let error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
                    .listRowBackground(Color.clear)
            }
            if !proposed.isEmpty {
                ObjectivesGroupHeading("Waiting for you")
            }
            ForEach(proposed, id: \.id) { commitment in
                CommitmentsProposalRowView(commitment: commitment, isBusy: isBusy, onTrack: onTrack, onDiscard: onDiscard)
            }
            if !owe.isEmpty {
                ObjectivesGroupHeading("You owe")
            }
            ForEach(owe, id: \.id) { commitment in
                CommitmentsOpenRowView(commitment: commitment, isBusy: isBusy, onDone: onDone, onDrop: onDrop)
            }
            if !owed.isEmpty {
                ObjectivesGroupHeading("Owed to you")
            }
            ForEach(owed, id: \.id) { commitment in
                CommitmentsOpenRowView(commitment: commitment, isBusy: isBusy, onDone: onDone, onDrop: onDrop)
            }
            if didLoad, count == 0 {
                Text("No commitments.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                    .listRowBackground(Color.clear)
            }
        } header: {
            HStack {
                SectionHeader(title: "Commitments", count: count)
                Spacer()
                Button {
                    onAdd()
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .foregroundStyle(Theme.link)
                }
                .buttonStyle(.plain)
            }
        }
    }
}

private struct ObjectivesGroupHeading: View {
    let title: String

    init(_ title: String) {
        self.title = title
    }

    var body: some View {
        Text(title)
            .font(.caption.weight(.semibold))
            .foregroundStyle(Theme.textTertiary)
            .textCase(nil)
            .listRowBackground(Color.clear)
    }
}

private struct CommitmentsProposalRowView: View {
    let commitment: Commitment
    let isBusy: Bool
    let onTrack: @MainActor (Commitment) async -> Void
    let onDiscard: (Commitment) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            CommitmentsCommitmentHeaderView(commitment: commitment)
            HStack(spacing: Spacing.s) {
                ObjectivesSmallButtonView(title: "Track", isBusy: isBusy) {
                    await onTrack(commitment)
                }
                ObjectivesSmallButtonView(title: "Discard", isBusy: isBusy) {
                    onDiscard(commitment)
                }
            }
        }
        .padding(.vertical, Spacing.xs)
        .listRowBackground(Color.clear)
    }
}

private struct CommitmentsOpenRowView: View {
    let commitment: Commitment
    let isBusy: Bool
    let onDone: @MainActor (Commitment) async -> Void
    let onDrop: (Commitment) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            CommitmentsCommitmentHeaderView(commitment: commitment)
            HStack(spacing: Spacing.s) {
                ObjectivesSmallButtonView(title: "Done", isBusy: isBusy) {
                    await onDone(commitment)
                }
                ObjectivesSmallButtonView(title: "Drop", isBusy: isBusy) {
                    onDrop(commitment)
                }
            }
        }
        .padding(.vertical, Spacing.xs)
        .listRowBackground(Color.clear)
    }
}

private struct CommitmentsCommitmentHeaderView: View {
    let commitment: Commitment

    var body: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: Spacing.xs) {
                Text(commitment.summary)
                    .font(.body.weight(.medium))
                    .foregroundStyle(Theme.textPrimary)
                HStack(spacing: Spacing.s) {
                    Text(directionLabel(commitment.direction))
                        .font(.caption)
                        .foregroundStyle(Theme.textSecondary)
                    if !commitment.counterparty.isEmpty {
                        Text(commitment.counterparty)
                            .font(.caption)
                            .foregroundStyle(Theme.textTertiary)
                    }
                    if let dueAt = commitment.dueAt {
                        Text(Formatting.dueLabel(dueAt))
                            .font(.caption)
                            .foregroundStyle(Theme.textTertiary)
                    }
                }
            }
            Spacer()
        }
    }

    /// The direction sentence. An unknown direction is not "Proposed" (that is the `proposed`
    /// status) and never claims to be owed to the user.
    private func directionLabel(_ direction: CommitmentDirection) -> String {
        switch direction {
        case .byUser: return "You owe"
        case .toUser: return "Owed to you"
        case .unknown: return "Unknown"
        }
    }
}

/// The delegations section: review, in progress and the latest finished runs.
private struct DelegationsSectionView: View {
    let review: [Delegation]
    let inProgress: [Delegation]
    let finished: [Delegation]
    @Binding var expandedDelegationIDs: Set<String>
    let didLoad: Bool
    let error: String?
    let isBusy: Bool
    let onAccept: @MainActor (Delegation) async -> Void
    let onReject: @MainActor (Delegation) async -> Void
    let onCancel: (Delegation) -> Void

    private var count: Int {
        review.count + inProgress.count + finished.count
    }

    var body: some View {
        Section {
            if let error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
                    .listRowBackground(Color.clear)
            }
            if !didLoad {
                // A list that never loaded shows no empty state.
            } else if count == 0 {
                Text("Nothing delegated yet.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                    .listRowBackground(Color.clear)
            } else {
                delegationRows
            }
        } header: {
            SectionHeader(title: "Delegated work", count: count)
        }
    }

    @ViewBuilder
    private var delegationRows: some View {
        if !review.isEmpty {
            ObjectivesGroupHeading("Needs review")
        }
        ForEach(review, id: \.id) { delegation in
            DelegationRowView(
                delegation: delegation,
                isExpanded: expandedDelegationIDs.contains(delegation.id),
                isBusy: isBusy,
                onToggleExpanded: toggleExpanded,
                onAccept: onAccept,
                onReject: onReject,
                onCancel: onCancel
            )
        }
        if !inProgress.isEmpty {
            ObjectivesGroupHeading("In progress")
        }
        ForEach(inProgress, id: \.id) { delegation in
            DelegationRowView(
                delegation: delegation,
                isExpanded: expandedDelegationIDs.contains(delegation.id),
                isBusy: isBusy,
                onToggleExpanded: toggleExpanded,
                onAccept: onAccept,
                onReject: onReject,
                onCancel: onCancel
            )
        }
        if !finished.isEmpty {
            ObjectivesGroupHeading("Finished")
        }
        ForEach(finished, id: \.id) { delegation in
            DelegationRowView(
                delegation: delegation,
                isExpanded: expandedDelegationIDs.contains(delegation.id),
                isBusy: isBusy,
                onToggleExpanded: toggleExpanded,
                onAccept: onAccept,
                onReject: onReject,
                onCancel: onCancel
            )
        }
    }

    private func toggleExpanded(_ id: String) {
        if expandedDelegationIDs.contains(id) {
            expandedDelegationIDs.remove(id)
        } else {
            expandedDelegationIDs.insert(id)
        }
    }
}

private struct DelegationRowView: View {
    let delegation: Delegation
    let isExpanded: Bool
    let isBusy: Bool
    let onToggleExpanded: (String) -> Void
    let onAccept: @MainActor (Delegation) async -> Void
    let onReject: @MainActor (Delegation) async -> Void
    let onCancel: (Delegation) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            DelegationRowHeaderView(delegation: delegation)
            if !delegation.result.isEmpty {
                resultButton
                if isExpanded {
                    Text(delegation.result)
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                        .textSelection(.enabled)
                }
            }
            if delegation.status == .review {
                HStack(spacing: Spacing.s) {
                    ObjectivesSmallButtonView(title: "Accept", isBusy: isBusy) {
                        await onAccept(delegation)
                    }
                    ObjectivesSmallButtonView(title: "Reject", isBusy: isBusy) {
                        await onReject(delegation)
                    }
                }
            }
            if delegation.status == .running {
                HStack(spacing: Spacing.s) {
                    ObjectivesSmallButtonView(title: "Cancel", isBusy: isBusy) {
                        onCancel(delegation)
                    }
                }
            }
        }
        .padding(.vertical, Spacing.xs)
        .listRowBackground(Color.clear)
    }

    private var resultButton: some View {
        Button {
            onToggleExpanded(delegation.id)
        } label: {
            Text(isExpanded ? "Hide result" : "Show result")
                .font(.subheadline)
                .foregroundStyle(Theme.link)
        }
        .buttonStyle(.plain)
    }
}

private struct DelegationRowHeaderView: View {
    let delegation: Delegation

    var body: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: Spacing.xs) {
                HStack(spacing: Spacing.s) {
                    Text(ObjectivesDisplay.executorLabel(delegation.executor))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.textSecondary)
                    if !delegation.project.isEmpty {
                        Text(delegation.project)
                            .font(.caption)
                            .foregroundStyle(Theme.textTertiary)
                    }
                    StatusPill(text: ObjectivesDisplay.delegationStatusLabel(delegation.status), tone: ObjectivesDisplay.delegationStatusTone(delegation.status))
                }
                Text(delegation.brief)
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
            }
            Spacer()
        }
    }
}

/// A small pill-shaped action button used across the Objectives rows.
private struct ObjectivesSmallButtonView: View {
    let title: String
    var isBusy = false
    let action: () async -> Void

    var body: some View {
        Button {
            guard !isBusy else { return }
            Task { await action() }
        } label: {
            Text(title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.textPrimary)
                .opacity(isBusy ? 0.5 : 1)
                .padding(.horizontal, Spacing.m)
                .padding(.vertical, Spacing.s)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))
                .overlay(
                    RoundedRectangle(cornerRadius: Radii.small)
                        .stroke(Theme.border, lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
        .disabled(isBusy)
    }
}

/// The add-commitment sheet: direction, counterparty, summary and due date.
struct ObjectivesAddCommitmentSheet: View {
    let model: ObjectivesModel
    var onDone: () -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var direction: CommitmentDirection = .byUser
    @State private var counterparty = ""
    @State private var summary = ""
    @State private var dueDate = Date()
    @State private var hasDueDate = false
    @State private var error: String?
    @State private var isSubmitting = false

    var body: some View {
        NavigationStack {
            Form {
                Picker("Direction", selection: $direction) {
                    Text("I owe").tag(CommitmentDirection.byUser)
                    Text("Owed to me").tag(CommitmentDirection.toUser)
                }
                TextField("Counterparty", text: $counterparty)
                TextField("Summary", text: $summary)
                Toggle("Has a due date", isOn: $hasDueDate)
                if hasDueDate {
                    DatePicker("Due", selection: $dueDate, displayedComponents: [.date, .hourAndMinute])
                }
                if let error {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                }
            }
            .navigationTitle("Add a commitment")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: dismiss.callAsFunction)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Add", action: submit)
                        .disabled(summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSubmitting)
                }
            }
        }
    }

    private func submit() {
        let trimmed = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isSubmitting = true
        let dueMs = hasDueDate ? Int(dueDate.timeIntervalSince1970 * 1000) : nil
        Task {
            defer { isSubmitting = false }
            do {
                try await model.addCommitment(
                    direction: direction,
                    counterparty: counterparty.trimmingCharacters(in: .whitespacesAndNewlines),
                    summary: trimmed,
                    dueAt: dueMs
                )
                error = nil
                onDone()
            } catch {
                self.error = ObjectivesModel.errorMessage(from: error, fallback: "Could not add the commitment.")
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }
}

#Preview {
    NavigationStack {
        ObjectivesRootView()
    }
    .environment(AppSession())
}