import SwiftUI
import TaskbotKit

/// Creates a group chat: a name plus at least two Bots (rooms and hidden Bots are not eligible).
/// Parity with the web's CreateGroupModal; the server rejects fewer than two members.
struct GroupCreateSheet: View {
    @Environment(\.dismiss) private var dismiss
    let bots: [Bot]
    let client: TaskbotClient
    let onCreated: (String) -> Void
    var onUnauthorized: (@MainActor () -> Void)? = nil

    @State private var name = ""
    @State private var selectedIds: Set<String> = []
    @State private var error: String?
    @State private var isSaving = false

    private let nameLimit = 60

    private var candidates: [Bot] {
        bots
            .filter { $0.kind != .room }
            .sorted { lhs, rhs in
                if lhs.isPrimary != rhs.isPrimary { return lhs.isPrimary }
                return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }
    }

    private var canCreate: Bool {
        !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && selectedIds.count >= 2
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name", text: $name)
                        .onChange(of: name) { _, newValue in
                            if newValue.count > nameLimit {
                                name = String(newValue.prefix(nameLimit))
                            }
                        }
                } header: {
                    Text("Details")
                }

                Section {
                    if candidates.isEmpty {
                        Text("No Bots available. Pair at least two Bots to start a group.")
                            .font(.footnote)
                            .foregroundStyle(Theme.textSecondary)
                    } else {
                        ForEach(candidates, id: \.id) { bot in
                            Button {
                                toggle(bot.id)
                            } label: {
                                HStack {
                                    BotIcon(shape: bot.avatarShape, color: bot.avatarColor, size: 28)
                                    VStack(alignment: .leading, spacing: Spacing.xs) {
                                        Text(bot.name)
                                            .font(.body)
                                            .foregroundStyle(Theme.textPrimary)
                                        if !bot.label.isEmpty {
                                            Text(bot.label)
                                                .font(.caption)
                                                .foregroundStyle(Theme.textSecondary)
                                        }
                                    }
                                    Spacer()
                                    if selectedIds.contains(bot.id) {
                                        Image(systemName: "checkmark")
                                            .foregroundStyle(Theme.link)
                                    }
                                }
                            }
                            .disabled(isSaving)
                        }
                    }
                } header: {
                    Text("Bots in this group")
                } footer: {
                    Text("Pick at least 2 Bots.")
                }

                if let error {
                    Section {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                    }
                }
            }
            .navigationTitle("New group chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") {
                        Task {
                            await create()
                        }
                    }
                    .disabled(!canCreate || isSaving)
                }
            }
        }
    }

    private func toggle(_ id: String) {
        if selectedIds.contains(id) {
            selectedIds.remove(id)
        } else {
            selectedIds.insert(id)
        }
    }

    private func create() async {
        guard !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        error = nil
        do {
            let id = try await client.createRoom(
                name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                botIds: candidates.filter { selectedIds.contains($0.id) }.map(\.id)
            )
            onCreated(id)
            dismiss()
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            self.error = ChatErrorText.describe(error)
            if case TaskbotError.unauthorized = error {
                onUnauthorized?()
            }
        }
    }
}

#Preview("GroupCreateSheet") {
    let stubClient = TaskbotClient(baseURL: URL(string: "https://example.com")!, token: "stub")
    return GroupCreateSheet(bots: [], client: stubClient) { _ in }
}