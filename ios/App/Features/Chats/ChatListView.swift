import SwiftUI
import TaskbotKit

/// The Chats tab's list: bots and channels, with pull to refresh and a create button.
struct ChatListView: View {
    @Environment(AppSession.self) private var session
    @Bindable var model: ChatsModel
    @Binding var opened: ChatTarget?

    @State private var showsCreateSheet = false
    @State private var showsCreateGroupSheet = false

    var body: some View {
        List {
            if let error = model.error {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
            }
            botsSection
            channelsSection
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .refreshable {
            guard case .signedIn(let client) = session.state else { return }
            await model.reload(client: client)
        }
        .navigationTitle("Chats")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("New channel") {
                        showsCreateSheet = true
                    }
                    Button("New group chat") {
                        showsCreateGroupSheet = true
                    }
                } label: {
                    Image(systemName: "plus")
                }
                .accessibilityLabel("New")
            }
        }
        .sheet(isPresented: $showsCreateSheet) {
            if case .signedIn(let client) = session.state {
                ChannelCreateSheet(client: client, onCreated: {
                    Task { await model.reload(client: client) }
                }, onUnauthorized: {
                    session.handleUnauthorized()
                })
            }
        }
        .sheet(isPresented: $showsCreateGroupSheet) {
            if case .signedIn(let client) = session.state {
                GroupCreateSheet(bots: model.bots, client: client, onCreated: { id in
                    Task {
                        await model.reload(client: client)
                        opened = ChatTarget(botId: id, channelId: nil)
                    }
                }, onUnauthorized: {
                    session.handleUnauthorized()
                })
            }
        }
    }

    @ViewBuilder
    private var botsSection: some View {
        Section {
            ForEach(model.sortedBots, id: \.id) { bot in
                Button {
                    opened = ChatTarget(botId: bot.id, channelId: nil)
                } label: {
                    BotRow(bot: bot, live: model.liveState(for: bot.id))
                }
                .buttonStyle(.plain)
            }
        } header: {
            SectionHeader(title: "Bots", count: model.bots.isEmpty ? nil : model.bots.count)
        }
    }

    @ViewBuilder
    private var channelsSection: some View {
        Section {
            ForEach(model.sortedChannels, id: \.id) { channel in
                Button {
                    opened = ChatTarget(botId: channel.thread.id, channelId: channel.id)
                } label: {
                    ChannelRow(channel: channel)
                }
                .buttonStyle(.plain)
            }
        } header: {
            SectionHeader(title: "Channels", count: model.channels.isEmpty ? nil : model.channels.count)
        }
    }
}

private struct BotRow: View {
    let bot: Bot
    let live: LiveState?

    var body: some View {
        HStack(spacing: Spacing.m) {
            BotIcon(shape: bot.avatarShape, color: bot.avatarColor, size: 36)
            VStack(alignment: .leading, spacing: Spacing.xs) {
                Text(bot.name)
                    .font(.body.weight(.medium))
                    .foregroundStyle(Theme.textPrimary)
                if let preview = bot.lastPreview, !preview.isEmpty {
                    Text(preview)
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                        .lineLimit(1)
                }
            }
            Spacer()
            VStack(alignment: .trailing, spacing: Spacing.xs) {
                if let live, live.isRunning {
                    ProgressView()
                        .controlSize(.small)
                }
                Text(Formatting.relativeShort(bot.lastActivityAt))
                    .font(.caption)
                    .foregroundStyle(Theme.textTertiary)
                if bot.unread > 0 {
                    Circle()
                        .fill(Theme.link)
                        .frame(width: 8, height: 8)
                }
            }
        }
        .padding(.vertical, Spacing.xs)
    }
}

private struct ChannelRow: View {
    let channel: Channel

    var body: some View {
        HStack(spacing: Spacing.m) {
            Circle()
                .fill(ChatColor.color(named: channel.color))
                .frame(width: 10, height: 10)
            Text(channel.name)
                .font(.body.weight(.medium))
                .foregroundStyle(Theme.textPrimary)
            Spacer()
            if channel.unread {
                Circle()
                    .fill(Theme.link)
                    .frame(width: 8, height: 8)
            }
        }
        .padding(.vertical, Spacing.xs)
    }
}

/// The fixed palette for channel colours; the server only checks the name's shape.
enum ChatColor {
    static let names = [
        "pink", "blush", "sand", "orange", "amber",
        "green", "teal", "slate", "blue", "violet"
    ]

    private static let hexes: [String: UInt32] = [
        "pink": 0xF93498,
        "blush": 0xFB7E9A,
        "sand": 0xD9A05B,
        "orange": 0xF26B3A,
        "amber": 0xF5A623,
        "green": 0x14C16F,
        "teal": 0x13B7A2,
        "slate": 0x7A8CA3,
        "blue": 0x1E86FC,
        "violet": 0x8F59F9
    ]

    static func color(named name: String) -> Color {
        guard let hex = hexes[name.lowercased()] else { return .blue }
        return Color(
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255
        )
    }
}

#Preview("ChatListView") {
    NavigationStack {
        ChatListView(model: .previewStub(), opened: .constant(nil))
    }
    .environment(AppSession())
}
