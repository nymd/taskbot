import SwiftUI
import TaskbotKit

/// Past conversations for one bot: open, delete, and start a new conversation. Parity with the
/// web's ConversationsModal. Opening a conversation makes the server emit `switched`, which
/// `ChatModel` already handles by reloading, so opening just closes the sheet.
struct ConversationsSheet: View {
    @Environment(\.dismiss) private var dismiss
    let botId: String
    let client: TaskbotClient
    var onUnauthorized: (@MainActor () -> Void)? = nil

    @State private var conversations: [ConversationSummary] = []
    @State private var loaded = false
    @State private var error: String?
    @State private var reloadError: String?
    @State private var actionError: String?
    @State private var isBusy = false
    @State private var pendingDelete: ConversationSummary?

    var body: some View {
        NavigationStack {
            Group {
                if !loaded, let error {
                    errorState(error)
                } else {
                    list
                }
            }
            .navigationTitle("Conversations")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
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
            if let actionError {
                Text(actionError)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
            }
            if let reloadError {
                Text(reloadError)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
            }
            if !loaded {
                ProgressView()
                    .frame(maxWidth: .infinity)
            } else if conversations.isEmpty {
                Text("No conversations yet.")
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            } else {
                ForEach(conversations, id: \.generation) { conversation in
                    row(conversation)
                }
            }
            Section {
                PrimaryButton(title: "New conversation", enabled: !isBusy) {
                    Task {
                        await fresh()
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
            "Delete this conversation?",
            isPresented: Binding(
                get: { pendingDelete != nil },
                set: { if !$0 { pendingDelete = nil } }
            ),
            titleVisibility: .visible,
            presenting: pendingDelete
        ) { conversation in
            let generation = conversation.generation
            Button("Delete", role: .destructive) {
                Task {
                    await delete(generation: generation)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { conversation in
            Text("Delete “\(conversation.displayTitle)”?")
        }
    }

    @ViewBuilder
    private func row(_ conversation: ConversationSummary) -> some View {
        HStack(spacing: Spacing.m) {
            VStack(alignment: .leading, spacing: Spacing.xs) {
                Text(conversation.displayTitle)
                    .font(.body.weight(.medium))
                    .foregroundStyle(Theme.textPrimary)
                Text("\(conversation.messageCount) \(conversation.messageCount == 1 ? "message" : "messages") · \(Formatting.relativeShort(conversation.lastActivityAt))")
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            }
            Spacer()
            if conversation.current {
                StatusPill(text: "Current")
            } else {
                Button("Open") {
                    Task {
                        await open(generation: conversation.generation)
                    }
                }
                .buttonStyle(.borderless)
                .font(.footnote)
                .foregroundStyle(Theme.link)
                .disabled(isBusy)
                Button("Delete", role: .destructive) {
                    pendingDelete = conversation
                }
                .buttonStyle(.borderless)
                .font(.footnote)
                .disabled(isBusy)
            }
        }
        .padding(.vertical, Spacing.xs)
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
            conversations = try await client.conversations(botId: botId)
            loaded = true
            error = nil
            reloadError = nil
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            let message = ChatErrorText.describe(error)
            if loaded {
                reloadError = message
            } else {
                self.error = message
            }
            handleUnauthorizedIfNeeded(error)
        }
    }

    private func open(generation: Int) async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        actionError = nil
        do {
            _ = try await client.openConversation(botId: botId, generation: generation)
            dismiss()
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = ChatErrorText.describe(error)
            handleUnauthorizedIfNeeded(error)
        }
    }

    private func delete(generation: Int) async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        actionError = nil
        pendingDelete = nil
        do {
            try await client.deleteConversation(botId: botId, generation: generation)
            await load()
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = ChatErrorText.describe(error)
            handleUnauthorizedIfNeeded(error)
        }
    }

    private func fresh() async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        actionError = nil
        do {
            try await client.freshConversation(botId: botId)
            dismiss()
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            actionError = ChatErrorText.describe(error)
            handleUnauthorizedIfNeeded(error)
        }
    }

    private func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }
}

#Preview("ConversationsSheet") {
    let stubClient = TaskbotClient(baseURL: URL(string: "https://example.com")!, token: "stub")
    return ConversationsSheet(botId: "bot_1", client: stubClient)
}