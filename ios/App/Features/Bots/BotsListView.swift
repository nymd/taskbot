import SwiftUI
import TaskbotKit

/// The bot list: rows with icon, name, label and primary badge; swipe to delete (never the
/// primary), a toolbar plus for creating, and pull to refresh.
struct BotsListView: View {
    @Environment(AppSession.self) private var session

    let model: BotsModel

    @State private var showCreate = false
    @State private var deleteTarget: Bot?
    @State private var actionError: String?
    @State private var pushedBotID: String?

    var body: some View {
        VStack(spacing: 0) {
            if let error = actionError ?? model.loadError {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Spacing.l)
                    .padding(.top, Spacing.s)
            }
            listContent
        }
        .navigationTitle("Bots")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    showCreate = true
                } label: {
                    Image(systemName: "plus")
                }
                .accessibilityLabel("New bot")
            }
        }
        .sheet(isPresented: $showCreate) {
            CreateBotSheet(model: model) { bot in
                showCreate = false
                pushedBotID = bot.id
            }
        }
        .confirmationDialog(
            "Delete this Bot?",
            isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                if let bot = deleteTarget {
                    deleteTarget = nil
                    remove(bot)
                }
            }
            Button("Cancel", role: .cancel) {
                deleteTarget = nil
            }
        } message: {
            if let bot = deleteTarget {
                Text("Removes \(bot.name)'s chat, memories, skills and routines for good.")
            }
        }
        .background(hiddenPushDestination)
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            if case .signedIn(let client) = session.state {
                model.setClient(client)
            }
        }
    }

    @ViewBuilder
    private var listContent: some View {
        if model.isLoading && model.bots.isEmpty {
            ProgressView("Loading…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if model.visibleBots.isEmpty {
            errorOrEmptyState
        } else {
            List {
                ForEach(model.visibleBots, id: \.id) { bot in
                    NavigationLink(value: bot.id) {
                        BotsBotRow(bot: bot, isPrimary: model.isPrimary(bot))
                    }
                    .swipeActions(edge: .trailing) {
                        if !model.isPrimary(bot) {
                            Button(role: .destructive) {
                                deleteTarget = bot
                            } label: {
                                Label("Delete", systemImage: "trash")
                            }
                        }
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .refreshable {
                await model.reload()
            }
        }
    }

    /// A failed first load shows an error, not the empty state; retryable from here.
    @ViewBuilder
    private var errorOrEmptyState: some View {
        VStack(spacing: Spacing.l) {
            if let loadError = model.loadError {
                EmptyStateView(
                    symbol: "exclamationmark.triangle",
                    title: "Couldn't load bots.",
                    message: loadError
                )
            } else {
                EmptyStateView(
                    symbol: "cpu",
                    title: "No bots yet.",
                    message: "Create a Bot to start working with it."
                )
            }
            Button("Refresh") {
                Task { await model.reload() }
            }
            .font(.subheadline)
            .foregroundStyle(Theme.link)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var hiddenPushDestination: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .navigationDestination(item: $pushedBotID) { botID in
                BotSettingsView(botID: botID, model: model)
            }
    }

    private func remove(_ bot: Bot) {
        Task {
            do {
                try await model.delete(id: bot.id)
                actionError = nil
            } catch {
                actionError = BotsModel.errorMessage(from: error, fallback: "Could not delete the Bot.")
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }
}

/// One bot row: icon, name, label and the primary badge. Private: the Chats screen has its own row.
private struct BotsBotRow: View {
    let bot: Bot
    let isPrimary: Bool

    var body: some View {
        HStack(spacing: Spacing.m) {
            BotIcon(shape: bot.avatarShape, color: bot.avatarColor, size: 36)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: Spacing.s) {
                    Text(bot.name)
                        .font(.body.weight(.medium))
                        .foregroundStyle(Theme.textPrimary)
                    if isPrimary {
                        StatusPill(text: "Primary", tone: .link)
                    }
                }
                if !bot.label.isEmpty {
                    Text(bot.label)
                        .font(.subheadline)
                        .foregroundStyle(Theme.textSecondary)
                }
            }
            Spacer()
        }
        .padding(.vertical, Spacing.xs)
    }
}

#Preview {
    NavigationStack {
        BotsListView(model: BotsModel())
    }
    .environment(AppSession())
}
