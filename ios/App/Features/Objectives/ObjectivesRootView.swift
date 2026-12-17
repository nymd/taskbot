import SwiftUI
import TaskbotKit

/// The Objectives tab: objectives, commitments and delegated work in one scrollable list.
/// The shell wraps this in a `NavigationStack`, so no stack is added here.
struct ObjectivesRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = ObjectivesModel()
    @State private var actionError: String?
    @State private var showFinished = false
    @State private var expandedObjectiveIDs: Set<String> = []
    @State private var expandedDelegationIDs: Set<String> = []
    @State private var showAddCommitment = false

    @State private var cancelObjectiveTarget: Objective?
    @State private var deleteObjectiveTarget: Objective?
    @State private var discardCommitmentTarget: Commitment?
    @State private var dropCommitmentTarget: Commitment?
    @State private var cancelDelegationTarget: Delegation?

    private var openObjectives: [Objective] { ObjectivesDisplay.openObjectives(from: model.objectives) }
    private var finishedObjectives: [Objective] { ObjectivesDisplay.finishedObjectives(from: model.objectives) }
    private var commitmentGroups: (proposed: [Commitment], owe: [Commitment], owed: [Commitment]) {
        ObjectivesDisplay.commitmentGroups(from: model.commitments)
    }
    private var delegationGroups: (review: [Delegation], inProgress: [Delegation], finished: [Delegation]) {
        ObjectivesDisplay.delegationGroups(from: model.delegations)
    }

    var body: some View {
        Group {
            if model.isLoading && model.objectives.isEmpty && model.commitments.isEmpty && model.delegations.isEmpty {
                ProgressView("Loading…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                list
            }
        }
        .navigationTitle("Objectives")
        .background(Theme.background)
        .task {
            await connect()
            await listenForEvents()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await connect() }
            }
        }
        .onDisappear {
            model.stopPolling()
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
                    run("Could not cancel the objective.", model.cancelObjective(objective))
                }
            }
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
                    run("Could not delete the objective.", model.deleteObjective(objective))
                }
            }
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
                    run("Could not discard the commitment.", model.discardCommitment(commitment))
                }
            }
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
                    run("Could not drop the commitment.", model.dropCommitment(commitment))
                }
            }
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
                    run("Could not cancel the delegation.", model.cancelDelegation(delegation))
                }
            }
            Button("Keep it", role: .cancel) { cancelDelegationTarget = nil }
        } message: {
            if let delegation = cancelDelegationTarget { Text(delegation.brief) }
        }
    }

    // MARK: - list

    private var list: some View {
        List {
            objectivesSection
            commitmentsSection
            delegationsSection
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .refreshable {
            await model.reload()
        }
    }

    @ViewBuilder
    private var objectivesSection: some View {
        Section {
            if let error = actionError ?? model.loadError {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
                    .listRowBackground(Color.clear)
            }
            if openObjectives.isEmpty {
                Text("No open objectives.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                    .listRowBackground(Color.clear)
            } else {
                ForEach(openObjectives, id: \.id) { objective in
                    objectiveRow(objective)
                }
            }
            if !finishedObjectives.isEmpty {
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
                if showFinished {
                    ForEach(finishedObjectives, id: \.id) { objective in
                        objectiveRow(objective, collapsed: true)
                    }
                }
            }
        } header: {
            SectionHeader(title: "Objectives", count: openObjectives.count)
        }
    }

    @ViewBuilder
    private func objectiveRow(_ objective: Objective, collapsed: Bool = false) -> some View {
        let isExpanded = collapsed ? false : expandedObjectiveIDs.contains(objective.id)
        let doneSteps = objective.steps.filter(\.done).count
        let hasDetail = !objective.detail.isEmpty || !objective.steps.isEmpty || !objective.evidence.isEmpty
        VStack(alignment: .leading, spacing: Spacing.s) {
            HStack(alignment: .top, spacing: Spacing.s) {
                VStack(alignment: .leading, spacing: Spacing.xs) {
                    Text(objective.title)
                        .font(.body.weight(.medium))
                        .foregroundStyle(Theme.textPrimary)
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
                    }
                }
                Spacer()
            }
            if hasDetail {
                Button {
                    if expandedObjectiveIDs.contains(objective.id) {
                        expandedObjectiveIDs.remove(objective.id)
                    } else {
                        expandedObjectiveIDs.insert(objective.id)
                    }
                } label: {
                    Text(isExpanded ? "Hide details" : "Show details")
                        .font(.subheadline)
                        .foregroundStyle(Theme.link)
                }
                .buttonStyle(.plain)
                if isExpanded {
                    objectiveDetail(objective)
                }
            }
            objectivesActions(objective)
        }
        .padding(.vertical, Spacing.xs)
        .listRowBackground(Color.clear)
    }

    @ViewBuilder
    private func objectiveDetail(_ objective: Objective) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            if !objective.detail.isEmpty {
                Text(objective.detail)
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
            }
            if !objective.steps.isEmpty {
                ForEach(Array(objective.steps.enumerated()), id: \.offset) { _, step in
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
            if !objective.evidence.isEmpty {
                VStack(alignment: .leading, spacing: Spacing.xs) {
                    Text("Evidence")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.textTertiary)
                    Text(objective.evidence)
                        .font(.subheadline)
                        .foregroundStyle(Theme.textSecondary)
                }
            }
        }
    }

    @ViewBuilder
    private func objectivesActions(_ objective: Objective) -> some View {
        HStack(spacing: Spacing.s) {
            switch objective.status {
            case .active, .waiting, .verifying:
                smallButton("Pause") { run("Could not pause the objective.", model.pauseObjective(objective)) }
            case .paused, .blocked:
                smallButton("Resume") { run("Could not resume the objective.", model.resumeObjective(objective)) }
            default:
                EmptyView()
            }
            if objective.status != .done && objective.status != .canceled {
                smallButton("Cancel") { cancelObjectiveTarget = objective }
            }
            smallButton("Delete") { deleteObjectiveTarget = objective }
        }
    }

    // MARK: - commitments

    @ViewBuilder
    private var commitmentsSection: some View {
        let groups = commitmentGroups
        Section {
            ForEach(groups.proposed, id: \.id) { commitment in
                commitmentRow(commitment, proposed: true)
            }
            ForEach(groups.owe, id: \.id) { commitment in
                commitmentRow(commitment, proposed: false)
            }
            ForEach(groups.owed, id: \.id) { commitment in
                commitmentRow(commitment, proposed: false)
            }
            if groups.proposed.isEmpty, groups.owe.isEmpty, groups.owed.isEmpty {
                Text("No commitments.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                    .listRowBackground(Color.clear)
            }
        } header: {
            SectionHeader(title: "Commitments", count: groups.proposed.count + groups.owe.count + groups.owed.count)
        }
    }

    @ViewBuilder
    private func commitmentRow(_ commitment: Commitment, proposed: Bool) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: Spacing.xs) {
                    Text(commitment.summary)
                        .font(.body.weight(.medium))
                        .foregroundStyle(Theme.textPrimary)
                    HStack(spacing: Spacing.s) {
                        Text(proposed ? "Proposed" : (commitment.direction == .byUser ? "You owe" : "Owed to you"))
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
            HStack(spacing: Spacing.s) {
                if proposed {
                    smallButton("Track") { run("Could not track the commitment.", model.trackCommitment(commitment)) }
                    smallButton("Discard") { discardCommitmentTarget = commitment }
                } else {
                    smallButton("Done") { run("Could not complete the commitment.", model.completeCommitment(commitment)) }
                    smallButton("Drop") { dropCommitmentTarget = commitment }
                }
            }
        }
        .padding(.vertical, Spacing.xs)
        .listRowBackground(Color.clear)
    }

    // MARK: - delegations

    @ViewBuilder
    private var delegationsSection: some View {
        let groups = delegationGroups
        Section {
            ForEach(groups.review, id: \.id) { delegation in
                delegationRow(delegation)
            }
            ForEach(groups.inProgress, id: \.id) { delegation in
                delegationRow(delegation)
            }
            ForEach(groups.finished, id: \.id) { delegation in
                delegationRow(delegation)
            }
            if groups.review.isEmpty, groups.inProgress.isEmpty, groups.finished.isEmpty {
                Text("Nothing delegated yet.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                    .listRowBackground(Color.clear)
            }
        } header: {
            SectionHeader(title: "Delegated work", count: groups.review.count + groups.inProgress.count + groups.finished.count)
        }
    }

    @ViewBuilder
    private func delegationRow(_ delegation: Delegation) -> some View {
        let isExpanded = expandedDelegationIDs.contains(delegation.id)
        VStack(alignment: .leading, spacing: Spacing.s) {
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
            if !delegation.result.isEmpty {
                Button {
                    if expandedDelegationIDs.contains(delegation.id) {
                        expandedDelegationIDs.remove(delegation.id)
                    } else {
                        expandedDelegationIDs.insert(delegation.id)
                    }
                } label: {
                    Text(isExpanded ? "Hide result" : "Show result")
                        .font(.subheadline)
                        .foregroundStyle(Theme.link)
                }
                .buttonStyle(.plain)
                if isExpanded {
                    Text(delegation.result)
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                        .textSelection(.enabled)
                }
            }
            if delegation.status == .review {
                HStack(spacing: Spacing.s) {
                    smallButton("Accept") { run("Could not accept the delegation.", model.acceptDelegation(delegation)) }
                    smallButton("Reject") { run("Could not reject the delegation.", model.rejectDelegation(delegation)) }
                }
            }
            if delegation.status == .running {
                HStack(spacing: Spacing.s) {
                    smallButton("Cancel") { cancelDelegationTarget = delegation }
                }
            }
        }
        .padding(.vertical, Spacing.xs)
        .listRowBackground(Color.clear)
    }

    // MARK: - shared

    private func smallButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.textPrimary)
                .padding(.horizontal, Spacing.m)
                .padding(.vertical, Spacing.s)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))
                .overlay(
                    RoundedRectangle(cornerRadius: Radii.small)
                        .stroke(Theme.border, lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
    }

    private func run(_ fallback: String, _ operation: @escaping @MainActor () async throws -> Void) {
        Task {
            do {
                try await operation()
                actionError = nil
            } catch {
                actionError = ObjectivesModel.errorMessage(from: error, fallback: fallback)
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    // MARK: - session

    private func connect() async {
        guard case .signedIn(let client) = session.state else { return }
        model.setClient(client)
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
                    DatePicker("Due", selection: $dueDate, displayedComponents: [.date])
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