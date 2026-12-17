import SwiftUI
import TaskbotKit

/// The routines of every bot. There is no create route: a new routine is asked for in chat, which
/// the empty state says. Enabling one can answer 409 and the toggle reverts; deleting asks first.
struct RoutinesView: View {
    @Environment(AppSession.self) private var session
    let model: AutomationModel

    @State private var deleteTarget: AutomationRoutineRow?

    var body: some View {
        List {
            switch model.routinesState {
            case .loading:
                Text("Loading…")
                    .foregroundStyle(Theme.textSecondary)
            case .failed(let message):
                AutomationFooterText(text: message, tone: .danger)
            case .loaded(let rows):
                if rows.isEmpty {
                    EmptyStateView(
                        symbol: "clock",
                        title: "No routines yet.",
                        message: "Ask taskbot in chat, for example: “every Friday at 4pm, recap my week”."
                    )
                } else {
                    ForEach(rows) { row in
                        AutomationRoutineRowView(row: row) { enabled in
                            Task { await model.setRoutineEnabled(row, enabled: enabled) }
                        } run: {
                            Task { await model.runRoutine(row) }
                        } delete: {
                            deleteTarget = row
                        }
                    }
                }
            }
            if let note = model.routinesLoadNote {
                AutomationFooterText(text: note, tone: .danger)
            }
            if let error = model.actionError(for: .routines) {
                AutomationFooterText(text: error, tone: .danger)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Routines")
        .refreshable {
            await model.reload()
        }
        .confirmationDialog(
            "Delete this routine?",
            isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                if let row = deleteTarget {
                    deleteTarget = nil
                    Task { await model.deleteRoutine(row) }
                }
            }
            Button("Cancel", role: .cancel) {
                deleteTarget = nil
            }
        } message: {
            if let row = deleteTarget {
                Text(row.routine.name)
            }
        }
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            model.clearActionError(for: .routines)
        }
    }
}

/// One routine: its name, schedule and prompt, with run, delete and enable controls.
struct AutomationRoutineRowView: View {
    let row: AutomationRoutineRow
    let onToggle: (Bool) -> Void
    let run: () -> Void
    let delete: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            HStack(alignment: .center, spacing: Spacing.m) {
                VStack(alignment: .leading, spacing: Spacing.xs) {
                    Text(row.botName)
                        .font(.caption)
                        .foregroundStyle(Theme.textSecondary)
                    Text(row.routine.name)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.textPrimary)
                    Text(detail)
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                    Text(row.routine.prompt)
                        .font(.footnote)
                        .foregroundStyle(Theme.textTertiary)
                        .lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Toggle("", isOn: enabledBinding)
                    .labelsHidden()
                    .disabled(row.isBusy)
            }
            HStack(spacing: Spacing.m) {
                Button(action: run) {
                    Label("Run now", systemImage: "play")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(Theme.link)
                }
                .buttonStyle(.plain)
                .disabled(row.isBusy)
                Button(action: delete) {
                    Label("Delete", systemImage: "trash")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(Theme.danger)
                }
                .buttonStyle(.plain)
                .disabled(row.isBusy)
                Spacer()
            }
        }
        .padding(.vertical, Spacing.xs)
    }

    private var detail: String {
        let schedule = row.routine.description.isEmpty ? row.routine.schedule : row.routine.description
        guard row.routine.enabled else { return "Paused · \(schedule)" }
        if let nextRunAt = row.routine.nextRunAt {
            return "\(schedule) · next \(Formatting.relativeShort(nextRunAt))"
        }
        return schedule
    }

    /// The switch writes: `set` sends `PATCH /api/routines/:id`; a 409 reverts it on the next load.
    private var enabledBinding: Binding<Bool> {
        Binding(
            get: { row.routine.enabled },
            set: { newValue in
                onToggle(newValue)
            }
        )
    }
}

#Preview {
    NavigationStack {
        RoutinesView(model: AutomationModel())
    }
    .environment(AppSession())
}
