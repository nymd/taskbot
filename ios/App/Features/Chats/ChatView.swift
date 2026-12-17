import SwiftUI
import TaskbotKit

/// One conversation: a bot's chat or a channel's thread. Owns the transcript, the composer
/// and the channel extras (greeting, rename, delete).
struct ChatView: View {
    @Environment(AppSession.self) private var session
    let destination: ChatDestination
    let model: ChatsModel

    @State private var chat: ChatModel?
    @State private var draft = ""
    @State private var isSending = false
    @State private var answerText = ""
    @State private var showsRename = false
    @State private var renameText = ""
    @State private var showsDeleteConfirmation = false
    @State private var channelError: String?

    var body: some View {
        Group {
            if let chat {
                chatScreen(chat)
            } else if let channel = resolvedChannel {
                chatScreen(ChatModel(botId: channel.thread.id, channel: channel))
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle(title)
        .toolbar {
            if case .channel = destination, resolvedChannel != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    channelMenu
                }
            }
        }
        .task {
            await setUp()
        }
    }

    private var title: String {
        if let channel = resolvedChannel {
            return channel.name
        }
        return model.bots.first { $0.id == botId }?.name ?? "Chat"
    }

    private var botId: String {
        switch destination {
        case .bot(let id): return id
        case .channel: return resolvedChannel?.thread.id ?? ""
        }
    }

    private var resolvedChannel: Channel? {
        if case .channel(let channelId) = destination {
            return model.channels.first { $0.id == channelId }
        }
        return nil
    }

    @ViewBuilder
    private func chatScreen(_ chat: ChatModel) -> some View {
        VStack(spacing: 0) {
            transcript(chat)
            if let status = chat.statusLabel {
                statusRow(status)
            }
            if let error = chat.error {
                errorRow(error)
            }
            if let channel = chat.channel, channel.greetingPending {
                greetingCard(channel)
            }
            composer(chat)
        }
        .background(Theme.background)
    }

    @ViewBuilder
    private func transcript(_ chat: ChatModel) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Spacing.m) {
                    ForEach(foldItems(visible), id: \.id) { item in
                        switch item {
                        case .row(let row):
                            ChatRowView(
                                row: row,
                                chat: chat,
                                session: session,
                                answerText: $answerText,
                                channel: chat.channel
                            )
                            .id(row.seq)
                        case .earlierSteps(let count):
                            earlierStepsDisclosure(count: count)
                                .id(-1)
                        }
                    }
                }
                .padding(Spacing.l)
            }
            .onChange(of: lastRowIdentity(visible)) { _, _ in
                if let last = visible.last {
                    proxy.scrollTo(last.seq, anchor: .bottom)
                }
            }
            .onAppear {
                if let last = visible.last {
                    proxy.scrollTo(last.seq, anchor: .bottom)
                }
            }
        }
    }

    private var visible: [Row] {
        chat?.visibleRows ?? []
    }

    private var lastRowIdentity: ([Row]) -> String {
        { rows in
            guard let last = rows.last else { return "" }
            return "\(last.seq)-\(last.updatedSeq)"
        }
    }

    private enum ChatFoldItem: Identifiable {
        case row(Row)
        case earlierSteps(Int)

        var id: Int {
            switch self {
            case .row(let row): return row.seq
            case .earlierSteps: return -1
            }
        }
    }

    private func foldItems(_ rows: [Row]) -> [ChatFoldItem] {
        var boundaryIndex: Int?
        for index in rows.indices.reversed() {
            if case .message(let body) = rows[index].body, body.role == .assistant {
                boundaryIndex = index
                break
            }
        }
        guard let boundary = boundaryIndex else {
            return rows.map { .row($0) }
        }
        let boundarySeq = rows[boundary].seq
        var items: [ChatFoldItem] = []
        var insertedDisclosure = false
        for row in rows {
            if case .message = row.body {
                items.append(.row(row))
                continue
            }
            if row.seq < boundarySeq {
                if !insertedDisclosure {
                    insertedDisclosure = true
                }
                continue
            }
            items.append(.row(row))
        }
        if insertedDisclosure {
            let count = rows.prefix { $0.seq < boundarySeq }.filter { row in
                if case .message = row.body { return false }
                return true
            }.count
            items.insert(.earlierSteps(count), at: 0)
        }
        return items
    }

    @ViewBuilder
    private func earlierStepsDisclosure(count: Int) -> some View {
        Text("\(count) earlier steps")
            .font(.footnote)
            .foregroundStyle(Theme.textTertiary)
    }

    @ViewBuilder
    private func statusRow(_ status: String) -> some View {
        HStack(spacing: Spacing.s) {
            ProgressView()
                .controlSize(.small)
            Text(status)
                .font(.footnote)
                .foregroundStyle(Theme.textSecondary)
            Spacer()
            Button("Stop") {
                guard let chat, let client = currentClient() else { return }
                Task {
                    await chat.interrupt(client: client)
                }
            }
            .font(.footnote)
            .foregroundStyle(Theme.danger)
        }
        .padding(.horizontal, Spacing.l)
        .padding(.vertical, Spacing.s)
        .background(Theme.surface)
    }

    @ViewBuilder
    private func errorRow(_ error: String) -> some View {
        Text(error)
            .font(.footnote)
            .foregroundStyle(Theme.danger)
            .padding(.horizontal, Spacing.l)
            .padding(.vertical, Spacing.s)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surface)
    }

    @ViewBuilder
    private func greetingCard(_ channel: Channel) -> some View {
        VStack(alignment: .leading, spacing: Spacing.m) {
            Text("Would you like suggestions for this channel?")
                .font(.subheadline)
                .foregroundStyle(Theme.textPrimary)
            HStack(spacing: Spacing.s) {
                PrimaryButton(title: "Yes") {
                    Task {
                        await answerGreeting(channel: channel, choice: .yes)
                    }
                }
                SecondaryButton(title: "No") {
                    Task {
                        await answerGreeting(channel: channel, choice: .no)
                    }
                }
                SecondaryButton(title: "Later") {
                    Task {
                        await answerGreeting(channel: channel, choice: .later)
                    }
                }
            }
        }
        .padding(Spacing.l)
        .background(Theme.surface)
    }

    @ViewBuilder
    private func composer(_ chat: ChatModel) -> some View {
        HStack(alignment: .bottom, spacing: Spacing.s) {
            TextField("Message", text: $draft, axis: .vertical)
                .lineLimit(1...5)
                .textFieldStyle(.plain)
                .padding(Spacing.s)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.medium))
                .overlay(
                    RoundedRectangle(cornerRadius: Radii.medium)
                        .stroke(Theme.border, lineWidth: 1)
                )
            Button {
                Task {
                    await send(chat: chat)
                }
            } label: {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.system(size: 28))
                    .foregroundStyle(draft.trimmingCharacters(in: .whitespaces).isEmpty || isSending
                        ? Theme.textTertiary : Theme.link)
            }
            .disabled(draft.trimmingCharacters(in: .whitespaces).isEmpty || isSending)
        }
        .padding(Spacing.l)
        .background(Theme.background)
    }

    @ViewBuilder
    private var channelMenu: some View {
        Menu {
            Button("Rename") {
                renameText = resolvedChannel?.name ?? ""
                showsRename = true
            }
            Button("Delete", role: .destructive) {
                showsDeleteConfirmation = true
            }
        } label: {
            Image(systemName: "ellipsis.circle")
        }
        .alert("Rename channel", isPresented: $showsRename) {
            TextField("Name", text: $renameText)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                Task {
                    await rename()
                }
            }
        }
        .confirmationDialog(
            "Delete \(resolvedChannel?.name ?? "channel")?",
            isPresented: $showsDeleteConfirmation,
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                Task {
                    await delete()
                }
            }
            Button("Cancel", role: .cancel) {}
        }
    }

    private func currentClient() -> TaskbotClient? {
        guard case .signedIn(let client) = session.state else { return nil }
        return client
    }

    private func setUp() async {
        guard let client = currentClient() else { return }
        let newChat = ChatModel(botId: botId, channel: resolvedChannel)
        chat = newChat
        await newChat.load(client: client)
        for await event in session.events() {
            guard let chat else { return }
            await chat.apply(event, client: client)
        }
    }

    private func send(chat: ChatModel) async {
        guard let client = currentClient() else { return }
        let text = draft.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return }
        isSending = true
        defer { isSending = false }
        do {
            try await chat.send(client: client, text: text)
            draft = ""
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                session.handleUnauthorized()
            } else {
                chat.error = ChatErrorText.describe(error)
            }
        } catch {
            chat.error = "Could not send the message."
        }
    }

    private func answerGreeting(channel: Channel, choice: GreetingChoice) async {
        guard let client = currentClient() else { return }
        do {
            let updated = try await client.channelGreeting(id: channel.id, choice: choice)
            if choice == .yes {
                _ = try await client.sendMessage(botId: channel.thread.id, text: "Yes, suggest some tasks you can do in this channel")
            }
            var channels = model.channels
            if let index = channels.firstIndex(where: { $0.id == updated.id }) {
                channels[index] = updated
            }
            model.apply(channels)
        } catch {
            channelError = ChatErrorText.describe(error)
        }
    }

    private func rename() async {
        guard let client = currentClient(), let channel = resolvedChannel else { return }
        do {
            _ = try await client.renameChannel(id: channel.id, name: renameText)
            await model.reload(client: client)
        } catch {
            channelError = ChatErrorText.describe(error)
        }
    }

    private func delete() async {
        guard let client = currentClient(), let channel = resolvedChannel else { return }
        do {
            try await client.deleteChannel(id: channel.id)
            await model.reload(client: client)
        } catch let error as TaskbotError {
            if case .conflict(let message) = error {
                channelError = message
            } else {
                channelError = ChatErrorText.describe(error)
            }
        } catch {
            channelError = "Could not delete the channel."
        }
    }
}

#Preview("ChatView") {
    NavigationStack {
        ChatView(destination: .bot("stub"), model: .previewStub())
    }
    .environment(AppSession())
}
