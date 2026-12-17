import SwiftUI
import TaskbotKit

/// Membership of a group chat: lists the members, adds non-room Bots and removes members down
/// to a minimum of two. Parity with the web's MembersCard.
struct MembersSheet: View {
    @Environment(\.dismiss) private var dismiss
    let roomId: String
    let bots: [Bot]
    let client: TaskbotClient
    var onUnauthorized: (@MainActor () -> Void)? = nil

    @State private var members: [RoomMember]?
    @State private var error: String?
    @State private var isBusy = false
    @State private var pendingRemoval: RoomMember?

    private var memberIds: Set<String> {
        Set((members ?? []).map(\.id))
    }

    /// The confirmation dialog's visible title names the member being removed.
    private var removalTitle: String {
        pendingRemoval.map { "Remove \($0.name)?" } ?? ""
    }

    private var candidates: [Bot] {
        bots
            .filter { $0.kind != .room && !memberIds.contains($0.id) }
            .sorted { lhs, rhs in
                if lhs.isPrimary != rhs.isPrimary { return lhs.isPrimary }
                return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }
    }

    var body: some View {
        NavigationStack {
            Group {
                if members == nil, let error {
                    errorState(error)
                } else {
                    list
                }
            }
                .navigationTitle("Members")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Done") {
                            dismiss()
                        }
                    }
                }
                .task {
                    await load()
                }
        }
    }

    private var list: some View {
        List {
            if let error {
                Section {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                }
            }
            if members == nil {
                ProgressView()
                    .frame(maxWidth: .infinity)
            } else {
                Section {
                    ForEach(members ?? [], id: \.id) { member in
                        HStack(spacing: Spacing.m) {
                            VStack(alignment: .leading, spacing: Spacing.xs) {
                                Text(member.name)
                                    .font(.body)
                                    .foregroundStyle(Theme.textPrimary)
                                if !member.label.isEmpty {
                                    Text(member.label)
                                        .font(.caption)
                                        .foregroundStyle(Theme.textSecondary)
                                }
                            }
                            Spacer()
                            Button("Remove", role: .destructive) {
                                pendingRemoval = member
                            }
                            .buttonStyle(.borderless)
                            .font(.footnote)
                            .disabled(isBusy || (members?.count ?? 0) <= 2)
                        }
                        .padding(.vertical, Spacing.xs)
                    }
                } header: {
                    Text("In this group")
                } footer: {
                    Text("A group needs at least 2 members.")
                }

                if !candidates.isEmpty {
                    Section("Add a Bot") {
                        ForEach(candidates, id: \.id) { bot in
                            Button {
                                Task {
                                    await add(bot.id)
                                }
                            } label: {
                                HStack {
                                    Text(bot.name)
                                        .font(.body)
                                        .foregroundStyle(Theme.textPrimary)
                                    Spacer()
                                    Image(systemName: "plus.circle")
                                        .foregroundStyle(Theme.link)
                                }
                            }
                            .disabled(isBusy)
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .refreshable {
            await load()
        }
        .confirmationDialog(
            removalTitle,
            isPresented: Binding(
                get: { pendingRemoval != nil },
                set: { if !$0 { pendingRemoval = nil } }
            ),
            titleVisibility: .visible,
            presenting: pendingRemoval
        ) { member in
            Button("Remove", role: .destructive) {
                let id = member.id
                Task {
                    await remove(id)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { member in
            Text("Remove \(member.name) from the group?")
        }
    }

    private func errorState(_ error: String) -> some View {
        VStack(spacing: Spacing.m) {
            Text(error)
                .font(.footnote)
                .foregroundStyle(Theme.danger)
                .multilineTextAlignment(.center)
            Button("Retry") {
                Task {
                    await load()
                }
            }
            .font(.footnote)
            .foregroundStyle(Theme.link)
        }
        .padding(Spacing.xl)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func load() async {
        do {
            members = try await client.roomMembers(roomId: roomId)
            error = nil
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

    private func add(_ botId: String) async {
        await save((members ?? []).map(\.id) + [botId])
    }

    private func remove(_ botId: String) async {
        pendingRemoval = nil
        await save((members ?? []).map(\.id).filter { $0 != botId })
    }

    private func save(_ ids: [String]) async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        error = nil
        do {
            _ = try await client.setRoomMembers(roomId: roomId, botIds: ids)
            await load()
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

#Preview("MembersSheet") {
    let stubClient = TaskbotClient(baseURL: URL(string: "https://example.com")!, token: "stub")
    return MembersSheet(roomId: "bot_room", bots: [], client: stubClient)
}