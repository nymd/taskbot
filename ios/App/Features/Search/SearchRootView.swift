import SwiftUI
import TaskbotKit

/// Search: filters the bot list client-side over name, label and description, like the web's
/// SearchModal (there is no server search route). Opening a result pushes `ChatView` with this
/// view's own `ChatsModel`. The More tab owns the NavigationStack, so none is added here.
struct SearchRootView: View {
    @Environment(AppSession.self) private var session
    @State private var model = ChatsModel()
    @State private var query = ""
    @State private var opened: ChatTarget?
    @State private var isLoading = false

    var body: some View {
        Group {
            if isLoading {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if results.isEmpty, !isSearching {
                EmptyStateView(symbol: "magnifyingglass", title: "No Bots yet", message: "Pair a Bot to search it here.")
            } else if results.isEmpty {
                EmptyStateView(symbol: "magnifyingglass", title: "No results", message: "No Bots match “\(query.trimmingCharacters(in: .whitespacesAndNewlines))”")
            } else {
                resultList
            }
        }
        .background(Theme.background)
        .navigationTitle("Search")
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search Bots, chats and settings")
        .navigationDestination(item: $opened) { target in
            ChatView(target: target, model: model)
                .id(target.id)
        }
        .task {
            model.onUnauthorized = { session.handleUnauthorized() }
            await reload()
        }
    }

    private var isSearching: Bool {
        !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Bots matching the query, primary first, then by most recent activity, like the web.
    private var results: [Bot] {
        let ordered = model.bots.sorted { lhs, rhs in
            if lhs.isPrimary != rhs.isPrimary { return lhs.isPrimary }
            return lhs.lastActivityAt > rhs.lastActivityAt
        }
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return ordered }
        return ordered.filter { bot in
            "\(bot.name) \(bot.label) \(bot.description)".lowercased().contains(needle)
        }
    }

    private var resultList: some View {
        List {
            if let error = model.error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
            }
            ForEach(results, id: \.id) { bot in
                Button {
                    opened = ChatTarget(botId: bot.id, channelId: nil)
                } label: {
                    SearchRow(bot: bot)
                }
                .buttonStyle(.plain)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .refreshable {
            await reload()
        }
    }

    private func reload() async {
        guard case .signedIn(let client) = session.state else { return }
        isLoading = true
        defer { isLoading = false }
        await model.reload(client: client)
    }
}

/// One search result: avatar, name with label, and a preview or description sub line.
private struct SearchRow: View {
    let bot: Bot

    var body: some View {
        HStack(spacing: Spacing.m) {
            BotIcon(shape: bot.avatarShape, color: bot.avatarColor, size: 36)
            VStack(alignment: .leading, spacing: Spacing.xs) {
                Text(displayName)
                    .font(.body.weight(.medium))
                    .foregroundStyle(Theme.textPrimary)
                Text(subtitle)
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
                    .lineLimit(1)
            }
            Spacer()
        }
        .padding(.vertical, Spacing.xs)
    }

    private var displayName: String {
        bot.label.isEmpty ? bot.name : "\(bot.name) · \(bot.label)"
    }

    private var subtitle: String {
        if let preview = bot.lastPreview, !preview.isEmpty {
            return preview
        }
        return bot.description.isEmpty ? "No messages yet" : bot.description
    }
}

#Preview {
    NavigationStack {
        SearchRootView()
    }
    .environment(AppSession())
}