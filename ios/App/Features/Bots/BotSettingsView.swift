import SwiftUI
import TaskbotKit

/// One bot's settings: General (fields, look, primary, delete), Skills and Memories.
/// Routines and Files belong to other screens and are not shown here.
struct BotSettingsView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss

    let botID: String
    let model: BotsModel

    @State private var section: BotSettingsSection = .general
    @State private var settings = BotSettingsResponse(memories: [], skills: [])
    @State private var settingsError: String?
    @State private var isLoadingSettings = false
    @State private var didLoadSettings = false
    @State private var actionError: String?
    @State private var skillEditor: SkillEditorTarget?
    @State private var deleteSkillTarget: BotSkill?

    var body: some View {
        Group {
            if let bot = model.bot(id: botID) {
                content(bot)
            } else {
                EmptyStateView(symbol: "exclamationmark.triangle", title: "Bot not found.", message: nil)
            }
        }
        .background(Theme.background)
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: botID) {
            await load()
        }
        .sheet(item: $skillEditor) { target in
            SkillEditorSheet(model: model, botID: botID, skill: target.skill) {
                skillEditor = nil
                Task { await load() }
            }
        }
        .confirmationDialog(
            "Delete this skill?",
            isPresented: Binding(get: { deleteSkillTarget != nil }, set: { if !$0 { deleteSkillTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                if let skill = deleteSkillTarget {
                    deleteSkillTarget = nil
                    removeSkill(skill)
                }
            }
            Button("Cancel", role: .cancel) {
                deleteSkillTarget = nil
            }
        } message: {
            if let skill = deleteSkillTarget {
                Text(skill.name)
            }
        }
        .alert(
            "Settings",
            isPresented: Binding(get: { actionError != nil }, set: { if !$0 { actionError = nil } }),
            presenting: actionError
        ) { _ in
            Button("OK", role: .cancel) { actionError = nil }
        } message: {
            Text($0)
        }
    }

    @ViewBuilder
    private func content(_ bot: Bot) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.l) {
                Picker("Sections", selection: $section) {
                    Text("General").tag(BotSettingsSection.general)
                    Text("Skills").tag(BotSettingsSection.skills)
                    Text("Memories").tag(BotSettingsSection.memories)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .padding(.horizontal, Spacing.l)

                switch section {
                case .general:
                    GeneralSection(bot: bot, model: model, onDeleted: { dismiss() }, onError: { message in actionError = message })
                case .skills:
                    SkillsSection(
                        bot: bot,
                        skills: settings.skills,
                        isLoading: isLoadingSettings && !didLoadSettings,
                        error: settingsError,
                        onRetry: { Task { await load() } },
                        onEdit: { skill in skillEditor = SkillEditorTarget(skill: skill) },
                        onAdd: { skillEditor = SkillEditorTarget(skill: nil) },
                        onDelete: { skill in deleteSkillTarget = skill }
                    )
                case .memories:
                    MemoriesSection(
                        bot: bot,
                        memories: settings.memories,
                        isLoading: isLoadingSettings && !didLoadSettings,
                        error: settingsError,
                        onRetry: { Task { await load() } },
                        model: model,
                        onDeleted: { Task { await load() } },
                        onError: { message in actionError = message }
                    )
                }

                Card {
                    NavigationLink {
                        BotFilesView(bot: bot, model: model)
                    } label: {
                        HStack {
                            Label("Files", systemImage: "folder")
                                .foregroundStyle(Theme.textPrimary)
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Theme.textTertiary)
                        }
                    }
                }
            }
            .padding(.bottom, Spacing.xl)
        }
        .refreshable {
            await load()
        }
    }

    private func load() async {
        guard case .signedIn(let client) = session.state else { return }
        model.setClient(client)
        isLoadingSettings = true
        defer {
            if !Task.isCancelled {
                isLoadingSettings = false
                didLoadSettings = true
            }
        }
        do {
            settings = try await client.botSettings(id: botID)
            settingsError = nil
        } catch is CancellationError {
            // Cancelled with the screen: keep any earlier state, show no error and no empty list.
            return
        } catch {
            settingsError = BotsModel.errorMessage(from: error, fallback: "Please try again.")
            model.handleUnauthorizedIfNeeded(error)
        }
    }

    private func removeSkill(_ skill: BotSkill) {
        Task {
            do {
                try await model.deleteSkill(id: skill.id)
                await load()
            } catch {
                actionError = BotsModel.errorMessage(from: error, fallback: "Could not delete the skill.")
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }
}

/// The settings sections, as tabs.
enum BotSettingsSection: Hashable {
    case general
    case skills
    case memories
}

/// What the skill editor sheet shows: an existing skill to edit, or nil for a new one.
struct SkillEditorTarget: Identifiable {
    let skill: BotSkill?
    var id: String { skill?.id ?? "new" }
}

// MARK: - General

/// The General section: look, text fields, effort, mode, and the primary/delete rows.
struct GeneralSection: View {
    let bot: Bot
    let model: BotsModel
    let onDeleted: () -> Void
    let onError: (String) -> Void

    @State private var draft: BotsGeneralDraft
    @State private var showLookPicker = false
    @State private var isSaving = false
    @State private var saved = false
    @State private var showDeleteConfirm = false

    init(bot: Bot, model: BotsModel, onDeleted: @escaping () -> Void, onError: @escaping (String) -> Void) {
        self.bot = bot
        self.model = model
        self.onDeleted = onDeleted
        self.onError = onError
        // A view initialiser must not write to the model, so the draft starts from the bot and
        // `seedDraftIfNeeded()` picks up any saved draft when the view appears.
        _draft = State(initialValue: BotsGeneralDraft(bot: bot))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.l) {
            Card {
                HStack(spacing: Spacing.m) {
                    BotIcon(shape: draft.avatarShape, color: draft.avatarColor, size: 72)
                    VStack(alignment: .leading, spacing: Spacing.s) {
                        Text(draft.name.isEmpty ? "New Bot" : draft.name)
                            .font(.headline)
                            .foregroundStyle(Theme.textPrimary)
                        Button(showLookPicker ? "Done" : "Change look") {
                            showLookPicker.toggle()
                        }
                        .font(.subheadline)
                        .foregroundStyle(Theme.link)
                    }
                    Spacer()
                }
                if showLookPicker {
                    LookPicker(
                        shape: Binding(
                            get: { draft.avatarShape },
                            set: { draft.avatarShape = $0; model.saveDraft(draft, for: bot.id); saved = false }
                        ),
                        color: Binding(
                            get: { draft.avatarColor },
                            set: { draft.avatarColor = $0; model.saveDraft(draft, for: bot.id); saved = false }
                        )
                    )
                }
            }

            Card {
                LabeledContent("Name") {
                    TextField("Name", text: editBinding(\.name))
                        .multilineTextAlignment(.trailing)
                }
                LabeledContent("Label") {
                    TextField("Add a label", text: editBinding(\.label))
                        .multilineTextAlignment(.trailing)
                }
                VStack(alignment: .leading, spacing: Spacing.xs) {
                    Text("About")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.textSecondary)
                    TextField("What is this Bot for?", text: editBinding(\.description), axis: .vertical)
                        .lineLimit(2...4)
                }
                VStack(alignment: .leading, spacing: Spacing.xs) {
                    Text("Instructions")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.textSecondary)
                    TextField("Standing guidance this Bot always follows", text: editBinding(\.instructions), axis: .vertical)
                        .lineLimit(4...8)
                }
                Picker("Thinking effort", selection: Binding(
                    get: { draft.effortOption },
                    set: { draft.effortOption = $0; model.saveDraft(draft, for: bot.id); saved = false }
                )) {
                    ForEach(BotsEffort.allCases, id: \.self) { option in
                        Text(option.label).tag(option)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                Picker("Used as", selection: Binding(
                    get: { draft.mode },
                    set: { draft.mode = $0; model.saveDraft(draft, for: bot.id); saved = false }
                )) {
                    Text("Private").tag(BotMode.personal)
                    Text("Shared").tag(BotMode.teammate)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }

            saveBar

            Card {
                if !model.isPrimary(bot) {
                    Button {
                        makePrimary()
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Make primary")
                                    .font(.body.weight(.medium))
                                    .foregroundStyle(Theme.textPrimary)
                                Text("Your go-to Bot. It reaches out first and keeps the others on track.")
                                    .font(.caption)
                                    .foregroundStyle(Theme.textSecondary)
                            }
                            Spacer()
                        }
                    }
                    .buttonStyle(.plain)
                }
                Button(role: .destructive) {
                    showDeleteConfirm = true
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Delete \(bot.name)")
                                .font(.body.weight(.medium))
                            Text(model.isPrimary(bot) ? "Make another Bot primary first." : "Removes its chat, memories, skills and routines for good.")
                                .font(.caption)
                                .foregroundStyle(Theme.textSecondary)
                        }
                        Spacer()
                    }
                }
                .buttonStyle(.plain)
                .disabled(model.isPrimary(bot))
                .opacity(model.isPrimary(bot) ? 0.5 : 1)
            }
        }
        .padding(.horizontal, Spacing.l)
        .onAppear {
            seedDraftIfNeeded()
        }
        .onChange(of: bot) { _, updated in
            // Re-seed the fields the user never touched; keep their edits on the rest.
            draft = model.reseedDraft(draft, for: updated)
        }
        .confirmationDialog(
            "Delete \(bot.name)?",
            isPresented: $showDeleteConfirm,
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                delete()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This cannot be undone.")
        }
    }

    /// Picks up the draft the model already holds (or seeds one from the bot) once the view
    /// appears; a view initialiser may not write to the model.
    private func seedDraftIfNeeded() {
        draft = model.draft(for: bot)
    }

    private var saveBar: some View {
        Card {
            HStack {
                if saved {
                    Text("Saved")
                        .font(.footnote)
                        .foregroundStyle(Theme.ready)
                } else if hasChanges {
                    Text("Unsaved changes")
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                }
                Spacer()
                if hasChanges {
                    Button("Discard") {
                        model.clearDraft(for: bot.id)
                        draft = model.draft(for: bot)
                        saved = false
                    }
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                }
                Button("Save changes") {
                    save()
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.link)
                .disabled(!canSave)
            }
        }
    }

    /// A binding into the draft that resets "Saved" as soon as the user edits.
    private func editBinding(_ keyPath: WritableKeyPath<BotsGeneralDraft, String>) -> Binding<String> {
        Binding(
            get: { draft[keyPath: keyPath] },
            set: { draft[keyPath: keyPath] = $0; model.saveDraft(draft, for: bot.id); saved = false }
        )
    }

    private var hasChanges: Bool {
        !draft.changedKeys(against: model.seed(for: bot.id) ?? draft).isEmpty
    }

    private var canSave: Bool {
        hasChanges && !isSaving && !draft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func save() {
        let patch = draft.patch(against: model.seed(for: bot.id) ?? draft)
        guard !isSaving, !draft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        isSaving = true
        Task {
            do {
                _ = try await model.update(id: bot.id, patch: patch)
                // The server's reply is now the seed; keep the draft's user edits on top.
                if let updated = model.bot(id: bot.id) {
                    draft = model.reseedDraft(draft, for: updated)
                }
                saved = true
            } catch {
                if let message = BotsModel.errorMessage(from: error, fallback: "Could not save the changes.") {
                    onError(message)
                }
                model.handleUnauthorizedIfNeeded(error)
            }
            isSaving = false
        }
    }

    private func makePrimary() {
        Task {
            do {
                try await model.makePrimary(id: bot.id)
            } catch {
                if let message = BotsModel.errorMessage(from: error, fallback: "Could not make the Bot primary.") {
                    onError(message)
                }
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    private func delete() {
        Task {
            do {
                try await model.delete(id: bot.id)
                model.clearDraft(for: bot.id)
                onDeleted()
            } catch {
                if let message = BotsModel.errorMessage(from: error, fallback: "Could not delete the Bot.") {
                    onError(message)
                }
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }
}

/// The effort options with their labels; `xhigh` shows as "Max".
enum BotsEffort: CaseIterable, Hashable {
    case low, medium, high, xhigh

    var label: String {
        switch self {
        case .low: return "Low"
        case .medium: return "Medium"
        case .high: return "High"
        case .xhigh: return "Max"
        }
    }

    var kit: BotEffort {
        switch self {
        case .low: return .low
        case .medium: return .medium
        case .high: return .high
        case .xhigh: return .xhigh
        }
    }

    init(kit: BotEffort) {
        switch kit {
        case .low: self = .low
        case .medium: self = .medium
        case .high: self = .high
        case .xhigh: self = .xhigh
        case .unknown: self = .medium
        }
    }
}

/// The shape/color pickers, listing cases by hand (the kit enums are not `CaseIterable`).
struct LookPicker: View {
    @Binding var shape: AvatarShape
    @Binding var color: AvatarColor

    private let shapes: [AvatarShape] = [.blob, .cloud, .square, .sparkle, .clover, .heart, .flower, .teardrop, .tablet, .wedge, .house, .star, .hex]
    private let colors: [AvatarColor] = [.black, .brown, .red, .yellow, .green, .cyan, .blue, .violet, .magenta, .gray]

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.m) {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: 5), spacing: Spacing.s) {
                ForEach(shapes, id: \.self) { option in
                    Button {
                        shape = option
                    } label: {
                        BotIcon(shape: option, color: color, size: 34)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .background(
                                RoundedRectangle(cornerRadius: Radii.small)
                                    .stroke(shape == option ? Theme.link : Color.clear, lineWidth: 2)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: 5), spacing: Spacing.s) {
                ForEach(colors, id: \.self) { option in
                    Button {
                        color = option
                    } label: {
                        BotIcon(shape: shape, color: option, size: 34)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .background(
                                RoundedRectangle(cornerRadius: Radii.small)
                                    .stroke(color == option ? Theme.link : Color.clear, lineWidth: 2)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

// MARK: - Skills

/// The skills list with add/edit/delete.
struct SkillsSection: View {
    let bot: Bot
    let skills: [BotSkill]
    let isLoading: Bool
    let error: String?
    let onRetry: () -> Void
    let onEdit: (BotSkill) -> Void
    let onAdd: () -> Void
    let onDelete: (BotSkill) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.l) {
            Card {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Skills")
                            .font(.headline)
                            .foregroundStyle(Theme.textPrimary)
                        Text("Step-by-step how-tos \(bot.name) follows for specific jobs.")
                            .font(.caption)
                            .foregroundStyle(Theme.textSecondary)
                    }
                    Spacer()
                    Button {
                        onAdd()
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("New skill")
                }
            }
            if isLoading {
                ProgressView("Loading skills…")
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, Spacing.l)
            } else if let error {
                VStack(spacing: Spacing.m) {
                    EmptyStateView(
                        symbol: "exclamationmark.triangle",
                        title: "Couldn't load skills.",
                        message: error
                    )
                    Button("Try again") {
                        onRetry()
                    }
                    .font(.subheadline)
                    .foregroundStyle(Theme.link)
                }
            } else if skills.isEmpty {
                EmptyStateView(
                    symbol: "sparkles",
                    title: "No skills yet.",
                    message: "Write down how you like something done and \(bot.name) will follow it every time."
                )
            } else {
                ForEach(skills, id: \.id) { skill in
                    Card {
                        HStack(alignment: .top, spacing: Spacing.m) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(skill.name)
                                    .font(.body.weight(.medium))
                                    .foregroundStyle(Theme.textPrimary)
                                Text(skill.description.isEmpty ? skill.body.split(separator: "\n").first.map(String.init) ?? "" : skill.description)
                                    .font(.caption)
                                    .foregroundStyle(Theme.textSecondary)
                            }
                            Spacer()
                            Button {
                                onEdit(skill)
                            } label: {
                                Image(systemName: "pencil")
                            }
                            .accessibilityLabel("Edit \(skill.name)")
                            Button(role: .destructive) {
                                onDelete(skill)
                            } label: {
                                Image(systemName: "trash")
                            }
                            .accessibilityLabel("Delete \(skill.name)")
                        }
                    }
                }
            }
        }
        .padding(.horizontal, Spacing.l)
    }
}

/// The skill editor sheet: name, description and steps; saves through the model.
struct SkillEditorSheet: View {
    @Environment(\.dismiss) private var dismiss

    let model: BotsModel
    let botID: String
    let skill: BotSkill?
    let onDone: () -> Void

    @State private var name: String
    @State private var skillDescription: String
    @State private var skillBody: String
    @State private var isSaving = false
    @State private var error: String?

    init(model: BotsModel, botID: String, skill: BotSkill?, onDone: @escaping () -> Void) {
        self.model = model
        self.botID = botID
        self.skill = skill
        self.onDone = onDone
        _name = State(initialValue: skill?.name ?? "")
        _skillDescription = State(initialValue: skill?.description ?? "")
        _skillBody = State(initialValue: skill?.body ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Skill name, e.g. Weekly report", text: $name)
                    TextField("When to use it (optional)", text: $skillDescription)
                }
                Section("Steps") {
                    TextField("Write the steps to follow", text: $skillBody, axis: .vertical)
                        .lineLimit(6...12)
                }
                if let error {
                    Section {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                    }
                }
            }
            .navigationTitle(skill == nil ? "New skill" : "Edit skill")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(skill == nil ? "Add skill" : "Save skill") {
                        save()
                    }
                    .disabled(!canSave)
                }
            }
        }
    }

    private var canSave: Bool {
        !isSaving
            && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !skillBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func save() {
        guard canSave else { return }
        isSaving = true
        Task {
            do {
                if let skill {
                    _ = try await model.updateSkill(id: skill.id, name: name, description: skillDescription, body: skillBody)
                } else {
                    _ = try await model.createSkill(botId: botID, name: name, description: skillDescription, body: skillBody)
                }
                onDone()
            } catch {
                self.error = BotsModel.errorMessage(from: error, fallback: "Could not save the skill.")
                model.handleUnauthorizedIfNeeded(error)
            }
            isSaving = false
        }
    }
}

// MARK: - Memories

/// The memories list with delete.
struct MemoriesSection: View {
    let bot: Bot
    let memories: [BotMemory]
    let isLoading: Bool
    let error: String?
    let onRetry: () -> Void
    let model: BotsModel
    let onDeleted: () -> Void
    let onError: (String) -> Void

    @State private var deleteTarget: BotMemory?

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.l) {
            Card {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Memories")
                        .font(.headline)
                        .foregroundStyle(Theme.textPrimary)
                    Text("What \(bot.name) remembers about you.")
                        .font(.caption)
                        .foregroundStyle(Theme.textSecondary)
                }
            }
            if isLoading {
                ProgressView("Loading memories…")
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, Spacing.l)
            } else if let error {
                VStack(spacing: Spacing.m) {
                    EmptyStateView(
                        symbol: "exclamationmark.triangle",
                        title: "Couldn't load memories.",
                        message: error
                    )
                    Button("Try again") {
                        onRetry()
                    }
                    .font(.subheadline)
                    .foregroundStyle(Theme.link)
                }
            } else if memories.isEmpty {
                EmptyStateView(
                    symbol: "brain.head.profile",
                    title: "Nothing yet.",
                    message: "Tell \(bot.name) about yourself, or just chat. It'll pick things up."
                )
            } else {
                ForEach(memories, id: \.id) { memory in
                    Card {
                        HStack(alignment: .top, spacing: Spacing.m) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(memory.text)
                                    .font(.body)
                                    .foregroundStyle(Theme.textPrimary)
                                HStack(spacing: Spacing.s) {
                                    StatusPill(text: sourceLabel(memory.source), tone: .neutral)
                                    Text(Formatting.shortDate(memory.createdAt))
                                        .font(.caption)
                                        .foregroundStyle(Theme.textTertiary)
                                }
                            }
                            Spacer()
                            Button(role: .destructive) {
                                deleteTarget = memory
                            } label: {
                                Image(systemName: "trash")
                            }
                            .accessibilityLabel("Forget this memory")
                        }
                    }
                }
            }
        }
        .padding(.horizontal, Spacing.l)
        .confirmationDialog(
            "Forget this memory?",
            isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Forget", role: .destructive) {
                if let memory = deleteTarget {
                    deleteTarget = nil
                    remove(memory)
                }
            }
            Button("Cancel", role: .cancel) {
                deleteTarget = nil
            }
        } message: {
            if let memory = deleteTarget {
                Text(memory.text)
            }
        }
    }

    private func sourceLabel(_ source: BotMemorySource) -> String {
        switch source {
        case .learned: return "Picked up"
        case .meeting: return "From a meeting"
        case .chat, .unknown: return "Saved in chat"
        }
    }

    private func remove(_ memory: BotMemory) {
        Task {
            do {
                try await model.deleteMemory(id: memory.id)
                onDeleted()
            } catch {
                if let message = BotsModel.errorMessage(from: error, fallback: "Could not forget the memory.") {
                    onError(message)
                }
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }
}
