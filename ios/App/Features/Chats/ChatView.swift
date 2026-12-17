import SwiftUI
import TaskbotKit

/// One conversation: a bot's chat or a channel's thread. Owns the transcript, the composer
/// and the channel extras (greeting, rename, delete).
struct ChatView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    let target: ChatTarget
    let model: ChatsModel

    @State private var chat: ChatModel?
    @State private var draft = ""
    @State private var isSending = false
    @State private var answerTexts: [Int: String] = [:]
    @State private var showsRename = false
    @State private var renameText = ""
    @State private var showsDeleteConfirmation = false
    @State private var channelError: String?
    @State private var isStepsExpanded = false
    @State private var isAnsweringGreeting = false
    @State private var isAnswering = false

    var body: some View {
        Group {
            if let chat {
                chatScreen(chat)
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle(title)
        .toolbar {
            if target.channelId != nil, resolvedChannel != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    channelMenu
                }
            }
        }
        .task {
            await setUp()
        }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active, let chat, let client = currentClient() else { return }
            Task {
                await chat.load(client: client)
            }
        }
        .onChange(of: resolvedChannel) { _, channel in
            chat?.channel = channel
        }
        .alert(
            channelError ?? "",
            isPresented: Binding(
                get: { channelError != nil },
                set: { if !$0 { channelError = nil } }
            )
        ) {
            Button("OK", role: .cancel) {}
        }
    }

    private var title: String {
        if let channel = resolvedChannel {
            return channel.name
        }
        return model.bots.first { $0.id == botId }?.name ?? "Chat"
    }

    private var botId: String {
        target.botId
    }

    private var resolvedChannel: Channel? {
        guard let channelId = target.channelId else { return nil }
        return model.channels.first { $0.id == channelId }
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
                    ForEach(foldItems, id: \.id) { item in
                        switch item {
                        case .row(let row):
                            ChatRowView(
                                row: row,
                                chat: chat,
                                session: session,
                                answerText: answerBinding(for: row),
                                isAnswering: $isAnswering,
                                channel: chat.channel
                            )
                            .id(row.seq)
                        case .earlierSteps:
                            earlierStepsDisclosure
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

    /// One answer field per question card, keyed by the row's seq.
    private func answerBinding(for row: Row) -> Binding<String> {
        Binding(
            get: { answerTexts[row.seq] ?? "" },
            set: { answerTexts[row.seq] = $0 }
        )
    }

    private var lastRowIdentity: ([Row]) -> String {
        { rows in
            guard let last = rows.last else { return "" }
            return "\(last.seq)-\(last.updatedSeq)"
        }
    }

    private enum ChatFoldItem: Identifiable {
        case row(Row)
        case earlierSteps

        var id: Int {
            switch self {
            case .row(let row): return row.seq
            case .earlierSteps: return -1
            }
        }
    }

    /// The index of the last assistant message; only tool calls and events before it fold.
    private var lastAssistantIndex: Int? {
        let rows = visible
        for index in rows.indices.reversed() {
            if case .message(let body) = rows[index].body, body.role == .assistant {
                return index
            }
        }
        return nil
    }

    /// Messages, cards and notices always render; tool calls and events before the last
    /// assistant message fold into one tappable disclosure.
    private var foldItems: [ChatFoldItem] {
        let rows = visible
        guard let boundary = lastAssistantIndex else {
            return rows.map { .row($0) }
        }
        let boundarySeq = rows[boundary].seq
        var items: [ChatFoldItem] = []
        var inserted = false
        for row in rows {
            if folds(row), row.seq < boundarySeq {
                if !inserted {
                    inserted = true
                    items.append(.earlierSteps)
                }
                continue
            }
            items.append(.row(row))
        }
        return items
    }

    private func folds(_ row: Row) -> Bool {
        switch row.body {
        case .toolCall, .event: return true
        default: return false
        }
    }

    /// One-line labels for the folded rows, shown when the disclosure is expanded.
    private var collapsedStepLabels: [String] {
        guard let boundary = lastAssistantIndex else { return [] }
        var labels: [String] = []
        for row in visible[..<boundary] {
            switch row.body {
            case .toolCall(let call): labels.append(call.label)
            case .event(let body): labels.append(body.text)
            default: break
            }
        }
        return labels
    }

    @ViewBuilder
    private var earlierStepsDisclosure: some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            Button {
                isStepsExpanded.toggle()
            } label: {
                Text(isStepsExpanded ? "Hide earlier steps" : "\(collapsedStepLabels.count) earlier steps")
                    .font(.footnote)
                    .foregroundStyle(Theme.link)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(collapsedStepLabels.count) earlier steps")
            if isStepsExpanded {
                ForEach(Array(collapsedStepLabels.enumerated()), id: \.offset) { _, label in
                    Text(label)
                        .font(.footnote)
                        .foregroundStyle(Theme.textTertiary)
                        .lineLimit(1)
                }
            }
        }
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
                .disabled(isAnsweringGreeting)
                SecondaryButton(title: "No") {
                    Task {
                        await answerGreeting(channel: channel, choice: .no)
                    }
                }
                .disabled(isAnsweringGreeting)
                SecondaryButton(title: "Later") {
                    Task {
                        await answerGreeting(channel: channel, choice: .later)
                    }
                }
                .disabled(isAnsweringGreeting)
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
                .disabled(isSending)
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
                    .foregroundStyle(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSending
                        ? Theme.textTertiary : Theme.link)
            }
            .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSending)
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
        // A channel chat waits for its channel to resolve; reload the channel list if the
        // target's channel is not known yet.
        if target.channelId != nil, resolvedChannel == nil {
            await model.reload(client: client)
        }
        let newChat = ChatModel(botId: botId, channel: resolvedChannel)
        newChat.onUnauthorized = { session.handleUnauthorized() }
        if let channelId = target.channelId {
            newChat.seed(live: resolvedChannel?.thread.live)
        } else {
            newChat.seed(live: model.liveState(for: botId))
        }
        chat = newChat
        // Subscribe before loading: events yielded during the load are buffered by the
        // stream and applied below, so nothing between the two is missed.
        let events = session.events()
        await newChat.load(client: client)
        for await event in events {
            await newChat.apply(event, client: client)
        }
    }

    private func send(chat: ChatModel) async {
        guard !isSending else { return }
        guard let client = currentClient() else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        isSending = true
        defer { isSending = false }
        do {
            try await chat.send(client: client, text: text)
            draft = ""
            chat.error = nil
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
        guard !isAnsweringGreeting else { return }
        guard let client = currentClient() else { return }
        isAnsweringGreeting = true
        defer { isAnsweringGreeting = false }
        do {
            let updated = try await client.channelGreeting(id: channel.id, choice: choice)
            chat?.channel = updated
            if choice == .yes {
                _ = try await client.sendMessage(botId: channel.thread.id, text: "Yes, suggest some tasks you can do in this channel")
            }
            var channels = model.channels
            if let index = channels.firstIndex(where: { $0.id == updated.id }) {
                channels[index] = updated
            }
            model.apply(channels)
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                session.handleUnauthorized()
            } else {
                channelError = ChatErrorText.describe(error)
            }
        } catch {
            channelError = ChatErrorText.describe(error)
        }
    }

    private func rename() async {
        guard let client = currentClient(), let channel = resolvedChannel else { return }
        do {
            _ = try await client.renameChannel(id: channel.id, name: renameText)
            await model.reload(client: client)
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                session.handleUnauthorized()
            } else {
                channelError = ChatErrorText.describe(error)
            }
        } catch {
            channelError = ChatErrorText.describe(error)
        }
    }

    private func delete() async {
        guard let client = currentClient(), let channel = resolvedChannel else { return }
        do {
            try await client.deleteChannel(id: channel.id)
            await model.reload(client: client)
            dismiss()
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                session.handleUnauthorized()
            } else if case .conflict(let message) = error {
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
        ChatView(target: ChatTarget(botId: "stub", channelId: nil), model: .previewStub())
    }
    .environment(AppSession())
}
