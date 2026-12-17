import SwiftUI
import TaskbotKit

/// The Memory tab: the four groups, each row's actions and the add form. The More tab wraps
/// this in its `NavigationStack`, so no stack is added here.
struct MemoryRootView: View {
    @Environment(AppSession.self) private var session
    @State private var model = MemoryModel()
    @State private var discardTarget: SharedMemory?
    @State private var deleteTarget: SharedMemory?
    @State private var isAdding = false

    var body: some View {
        List {
            if let error = model.loadError {
                Section {
                    VStack(alignment: .leading, spacing: Spacing.s) {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                        Button("Retry") {
                            Task { await model.reload() }
                        }
                        .font(.footnote.weight(.medium))
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            ForEach(MemoryModel.sections(from: model.memories)) { section in
                Section {
                    ForEach(section.items, id: \.id) { memory in
                        MemoryRowView(
                            memory: memory,
                            replacedBy: memory.replacesId.flatMap { model.memory(id: $0) },
                            onRemember: { Task { await model.remember(memory) } },
                            onDiscard: { discardTarget = memory },
                            onMarkOutdated: { Task { await model.markOutdated(memory) } },
                            onDelete: { deleteTarget = memory },
                            onSaveEdit: { kind, subject, text in
                                await model.edit(memory, kind: kind, subject: subject, text: text)
                            }
                        )
                    }
                } header: {
                    SectionHeader(title: section.title, count: section.items.count)
                }
            }
            if model.hasLoaded && model.loadError == nil && model.memories.isEmpty {
                Section {
                    EmptyStateView(symbol: "brain", title: "Nothing remembered yet.", message: nil)
                }
            }
            if !model.hasLoaded && model.loadError == nil {
                Section {
                    ProgressView("Loading…")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, Spacing.l)
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .refreshable {
            await model.reload()
        }
        .navigationTitle("Memory")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                AddMemorySheetButton(
                    isAdding: $isAdding,
                    onAdd: { kind, subject, text in
                        isAdding = true
                        defer { isAdding = false }
                        return await model.add(kind: kind, subject: subject, text: text)
                    }
                )
            }
        }
        .overlay(alignment: .bottom) {
            if let error = model.actionError {
                HStack(spacing: Spacing.s) {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                    Button {
                        model.actionError = nil
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(Theme.textTertiary)
                    }
                    .accessibilityLabel("Dismiss the error")
                }
                .padding(Spacing.s)
                .background(Theme.surface, in: Capsule())
                .padding(.bottom, Spacing.s)
            }
        }
        .confirmationDialog(
            "Discard this memory?",
            isPresented: Binding(get: { discardTarget != nil }, set: { if !$0 { discardTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Discard", role: .destructive) {
                if let target = discardTarget {
                    discardTarget = nil
                    remove(target)
                }
            }
            Button("Cancel", role: .cancel) {
                discardTarget = nil
            }
        } message: {
            if let target = discardTarget {
                Text(target.text)
            }
        }
        .confirmationDialog(
            "Delete this memory?",
            isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                if let target = deleteTarget {
                    deleteTarget = nil
                    remove(target)
                }
            }
            Button("Cancel", role: .cancel) {
                deleteTarget = nil
            }
        } message: {
            if let target = deleteTarget {
                Text(target.text)
            }
        }
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            if case .signedIn(let client) = session.state {
                model.setClient(client)
            }
        }
        .task {
            model.onUnauthorized = { session.handleUnauthorized() }
            await model.reload()
        }
        .task(id: session.isSignedIn) {
            await listenToEvents()
        }
    }

    /// A `memories` event means another surface changed the memories: reload the list.
    private func listenToEvents() async {
        guard case .signedIn = session.state else { return }
        for await event in session.events() {
            if case .memories = event {
                guard case .signedIn(let client) = session.state else { continue }
                model.setClient(client)
                await model.reload()
            }
        }
    }

    private func remove(_ memory: SharedMemory) {
        Task {
            await model.delete(memory)
        }
    }
}

/// One memory row: kind and status pills, subject, text, the "Replaces" line and the actions.
private struct MemoryRowView: View {
    let memory: SharedMemory
    let replacedBy: SharedMemory?
    let onRemember: () -> Void
    let onDiscard: () -> Void
    let onMarkOutdated: () -> Void
    let onDelete: () -> Void
    let onSaveEdit: (MemoryKind, String, String) async -> Bool

    @State private var editing = false
    @State private var kind: MemoryKind = .fact
    @State private var subject = ""
    @State private var text = ""

    private static let textMax = 1000
    private static let subjectMax = 120

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            HStack(spacing: Spacing.s) {
                StatusPill(text: kindLabel(memory.kind), tone: .neutral)
                if !memory.subject.isEmpty {
                    Text(memory.subject)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.textPrimary)
                }
                StatusPill(text: statusLabel(memory.status), tone: statusTone)
            }
            Text(memory.text)
                .font(.subheadline)
                .foregroundStyle(Theme.textPrimary)
            if let replacedBy {
                VStack(alignment: .leading, spacing: Spacing.xs) {
                    Text("Replaces")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.textTertiary)
                    Text(replacedBy.text)
                        .font(.caption)
                        .foregroundStyle(Theme.textSecondary)
                }
                .padding(Spacing.m)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))
            }
            HStack(spacing: Spacing.s) {
                switch memory.status {
                case .proposed:
                    SecondaryButton(title: "Remember", action: onRemember)
                    SecondaryButton(title: "Discard", role: .destructive, action: onDiscard)
                case .active:
                    SecondaryButton(title: editing ? "Close" : "Edit") {
                        if editing {
                            editing = false
                        } else {
                            kind = memory.kind == .unknown ? .fact : memory.kind
                            subject = memory.subject
                            text = memory.text
                            editing = true
                        }
                    }
                    SecondaryButton(title: "Mark outdated", action: onMarkOutdated)
                    SecondaryButton(title: "Delete", role: .destructive, action: onDelete)
                default:
                    SecondaryButton(title: "Delete", role: .destructive, action: onDelete)
                }
            }
            if editing, memory.status == .active {
                editForm
            }
        }
        .padding(.vertical, Spacing.xs)
    }

    private var editForm: some View {
        VStack(alignment: .leading, spacing: Spacing.m) {
            Picker("Kind", selection: $kind) {
                ForEach([MemoryKind.person, .org, .project, .preference, .fact], id: \.self) { option in
                    Text(kindLabel(option)).tag(option)
                }
            }
            .pickerStyle(.menu)
            .tint(Theme.textPrimary)
            TextField("Subject (optional)", text: $subject)
                .textFieldStyle(.roundedBorder)
            TextEditor(text: $text)
                .frame(minHeight: 80)
                .scrollContentBackground(.hidden)
                .padding(Spacing.xs)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))
            PrimaryButton(title: "Save", enabled: isValid) {
                let trimmedSubject = subject.trimmingCharacters(in: .whitespacesAndNewlines)
                let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
                Task {
                    if await onSaveEdit(kind, trimmedSubject, trimmedText) {
                        editing = false
                    }
                }
            }
        }
    }

    private var isValid: Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSubject = subject.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty
            && trimmed.utf16.count <= Self.textMax
            && trimmedSubject.utf16.count <= Self.subjectMax
    }

    private var statusTone: PillTone {
        switch memory.status {
        case .proposed: return .link
        case .outdated: return .neutral
        default: return .ready
        }
    }

    private func kindLabel(_ kind: MemoryKind) -> String {
        switch kind {
        case .person: return "Person"
        case .org: return "Org"
        case .project: return "Project"
        case .preference: return "Preference"
        case .fact: return "Fact"
        case .unknown: return "Unknown"
        }
    }

    private func statusLabel(_ status: MemoryStatus) -> String {
        switch status {
        case .active: return "Active"
        case .proposed: return "Proposed"
        case .outdated: return "Outdated"
        case .unknown: return "Unknown"
        }
    }
}

/// The "Add a memory" toolbar button and its sheet.
private struct AddMemorySheetButton: View {
    @Binding var isAdding: Bool
    let onAdd: (MemoryKind, String, String) async -> String?
    @State private var showing = false

    var body: some View {
        Button {
            showing = true
        } label: {
            Image(systemName: "plus")
        }
        .accessibilityLabel("Add a memory")
        .sheet(isPresented: $showing) {
            AddMemorySheet(isAdding: $isAdding, onAdd: onAdd)
        }
    }
}

/// The add form: kind, optional subject and the text. The sheet stays open with the typed text
/// until the memory was actually added, and shows its own failure inside the sheet.
private struct AddMemorySheet: View {
    @Binding var isAdding: Bool
    let onAdd: (MemoryKind, String, String) async -> String?
    @Environment(\.dismiss) private var dismiss

    @State private var kind: MemoryKind = .fact
    @State private var subject = ""
    @State private var text = ""
    @State private var isAdding = false
    @State private var isSubmitting = false
    @State private var submitError: String?

    private static let textMax = 1000
    private static let subjectMax = 120

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: Spacing.l) {
                Text("Kind")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.textSecondary)
                Picker("Kind", selection: $kind) {
                    ForEach([MemoryKind.person, .org, .project, .preference, .fact], id: \.self) { option in
                        Text(kindLabel(option)).tag(option)
                    }
                }
                .pickerStyle(.menu)
                .tint(Theme.textPrimary)

                TextField("Subject (optional, up to 120 characters)", text: $subject)
                    .textFieldStyle(.roundedBorder)

                TextEditor(text: $text)
                    .frame(minHeight: 120)
                    .scrollContentBackground(.hidden)
                    .padding(Spacing.xs)
                    .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))

                if let submitError {
                    Text(submitError)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                }

                PrimaryButton(title: isSubmitting ? "Adding…" : "Add", enabled: isValid && !isSubmitting) {
                    let trimmedSubject = subject.trimmingCharacters(in: .whitespacesAndNewlines)
                    let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !isAdding else {
                        submitError = "Adding a memory is already in progress."
                        return
                    }
                    isAdding = true
                    isSubmitting = true
                    submitError = nil
                    Task {
                        defer { isSubmitting = false }
                        if let message = await onAdd(kind, trimmedSubject, trimmedText) {
                            submitError = message
                        } else {
                            dismiss()
                        }
                    }
                }
                Spacer()
            }
            .padding(Spacing.l)
            .background(Theme.background)
            .navigationTitle("Add a memory")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
    }

    private var isValid: Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSubject = subject.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty
            && trimmed.utf16.count <= Self.textMax
            && trimmedSubject.utf16.count <= Self.subjectMax
    }

    private func kindLabel(_ kind: MemoryKind) -> String {
        switch kind {
        case .person: return "Person"
        case .org: return "Org"
        case .project: return "Project"
        case .preference: return "Preference"
        case .fact: return "Fact"
        case .unknown: return "Unknown"
        }
    }
}

#Preview {
    MemoryRootView()
        .environment(AppSession())
}
