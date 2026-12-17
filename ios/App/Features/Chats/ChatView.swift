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
    @State private var attachments = AttachmentsModel()
    @State private var showsPhotosPicker = false
    @State private var showsFileImporter = false
    /// Counts send taps so the composer can give a light haptic on send.
    @State private var sendTapCount = 0
    @State private var showsChannelEdit = false
    @State private var showsDeleteConfirmation = false
    @State private var showsConversations = false
    @State private var showsMembers = false
    @State private var showsDeleteGroupConfirmation = false
    @State private var channelError: String?
    @State private var isStepsExpanded = false
    @State private var isAnsweringGreeting = false
    @State private var isAnswering = false
    @State private var isOnScreen = false
    /// Whether the live state has been refreshed for the current appearance, so `onAppear` and
    /// `setUp` on the same appearance do not fetch it twice.
    @State private var hasRefreshedLive = false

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
            ToolbarItem(placement: .topBarTrailing) {
                menu
            }
        }
        .task {
            await setUp()
        }
        .onAppear {
            isOnScreen = true
            chat?.isVisible = true
            if let client = currentClient() {
                attachments.configure(client: client)
            }
            attachments.resumePollingIfNeeded()
            // Fetch current live state: the bot may have finished while this chat was off screen.
            if let chat {
                Task { await refreshLive(chat) }
            }
        }
        .onDisappear {
            isOnScreen = false
            chat?.isVisible = false
            hasRefreshedLive = false
            attachments.stopPolling()
        }
        .onChange(of: scenePhase) { _, phase in
            guard let chat else { return }
            chat.isSceneActive = phase == .active
            guard phase == .active, let client = currentClient() else { return }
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
        .sheet(isPresented: $showsChannelEdit) {
            channelEditSheet
        }
        .sheet(isPresented: $showsConversations) {
            conversationsSheet
        }
        .sheet(isPresented: $showsMembers) {
            membersSheet
        }
        .confirmationDialog(
            "Delete \(resolvedChannel?.name ?? "")?",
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
        .confirmationDialog(
            "Delete \(title)?",
            isPresented: $showsDeleteGroupConfirmation,
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                Task {
                    await deleteGroup()
                }
            }
            Button("Cancel", role: .cancel) {}
        }
    }

    @ViewBuilder
    private var channelEditSheet: some View {
        if let channel = resolvedChannel, let client = currentClient() {
            ChannelEditSheet(
                channel: channel,
                client: client,
                onSaved: { Task { await model.reload(client: client) } },
                onUnauthorized: { session.handleUnauthorized() }
            )
        }
    }

    @ViewBuilder
    private var conversationsSheet: some View {
        if let client = currentClient() {
            ConversationsSheet(botId: botId, client: client, onUnauthorized: { session.handleUnauthorized() })
        }
    }

    @ViewBuilder
    private var membersSheet: some View {
        if let client = currentClient() {
            MembersSheet(roomId: botId, bots: model.bots, client: client, onUnauthorized: { session.handleUnauthorized() })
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

    private var isRoomChat: Bool {
        model.bots.first { $0.id == botId }?.kind == .room
    }

    /// Channel chats get channel actions; group chats get member and group actions; bot chats
    /// get conversation actions. An unresolved channel target shows nothing until it resolves.
    @ViewBuilder
    private var menu: some View {
        if target.channelId != nil {
            if let channel = resolvedChannel {
                channelMenu(channel)
            }
        } else if isRoomChat {
            roomMenu
        } else {
            botMenu
        }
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
                    if chat.hasEarlier {
                        loadEarlierButton(chat)
                    }
                    ForEach(foldItems, id: \.id) { item in
                        switch item {
                        case .row(let row):
                            ChatRowView(
                                row: row,
                                chat: chat,
                                session: session,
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

    /// Fetches the page before the oldest loaded row.
    @ViewBuilder
    private func loadEarlierButton(_ chat: ChatModel) -> some View {
        Button {
            guard let client = currentClient() else { return }
            Task {
                await chat.loadEarlier(client: client)
            }
        } label: {
            Text(chat.isLoadingEarlier ? "Loading…" : "Load earlier")
                .font(.footnote)
                .foregroundStyle(Theme.link)
        }
        .buttonStyle(.plain)
        .disabled(chat.isLoadingEarlier)
        .frame(maxWidth: .infinity)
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
        VStack(spacing: Spacing.xs) {
            AttachmentsComposer(
                model: attachments,
                clientProvider: { currentClient() },
                isSending: isSending,
                showsPhotosPicker: $showsPhotosPicker,
                showsFileImporter: $showsFileImporter
            )
            HStack(alignment: .bottom, spacing: Spacing.s) {
                attachmentMenu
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
                    sendTapCount += 1
                    Task {
                        await send(chat: chat)
                    }
                } label: {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.system(size: 28))
                        .foregroundStyle(canSend ? Theme.link : Theme.textTertiary)
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
            }
            .padding(Spacing.l)
        }
        .background(Theme.background)
        .sensoryFeedback(.impact, trigger: sendTapCount)
    }

    /// The paperclip menu: a sibling of the text field and the send button, styled borderless so
    /// one tap fires one action. Its buttons only set `@State` flags; the pickers hang on the
    /// `AttachmentsComposer`, outside any menu.
    @ViewBuilder
    private var attachmentMenu: some View {
        Menu {
            Button("Photos") {
                showsPhotosPicker = true
            }
            Button("Files") {
                showsFileImporter = true
            }
        } label: {
            Image(systemName: "paperclip")
                .font(.system(size: 24))
                .foregroundStyle(canAttach ? Theme.link : Theme.textTertiary)
        }
        .buttonStyle(.borderless)
        .disabled(!canAttach)
        .accessibilityLabel("Attach a file")
    }

    /// Sending needs text or a ready chip, and no chip may be uploading, processing or failed;
    /// a pick still being read or uploaded also keeps Send disabled.
    private var canSend: Bool {
        !isSending && !attachments.hasLoadingChip && !attachments.hasBlockingChip && (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.fileIds.isEmpty)
    }

    private var canAttach: Bool {
        !isSending && attachments.remainingRoom > 0
    }

    @ViewBuilder
    private func channelMenu(_ channel: Channel) -> some View {
        Menu {
            Button("Edit") {
                showsChannelEdit = true
            }
            Button("Delete", role: .destructive) {
                showsDeleteConfirmation = true
            }
        } label: {
            Image(systemName: "ellipsis.circle")
        }
    }

    @ViewBuilder
    private var botMenu: some View {
        Menu {
            Button("New conversation") {
                Task {
                    await startFresh()
                }
            }
            Button("Conversations") {
                showsConversations = true
            }
        } label: {
            Image(systemName: "ellipsis.circle")
        }
    }

    @ViewBuilder
    private var roomMenu: some View {
        Menu {
            Button("New conversation") {
                Task {
                    await startFresh()
                }
            }
            Button("Conversations") {
                showsConversations = true
            }
            Button("Members") {
                showsMembers = true
            }
            Button("Delete group", role: .destructive) {
                showsDeleteGroupConfirmation = true
            }
        } label: {
            Image(systemName: "ellipsis.circle")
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
        // One model per chat: rebuilding it on every reappear blanks the transcript.
        let existing = chat
        let newChat: ChatModel
        if let existing {
            newChat = existing
        } else {
            let created = ChatModel(botId: botId, channel: resolvedChannel)
            created.onUnauthorized = { session.handleUnauthorized() }
            if let channelId = target.channelId {
                created.seed(live: resolvedChannel?.thread.live)
            } else {
                created.seed(live: model.liveState(for: botId))
            }
            chat = created
            newChat = created
        }
        newChat.isVisible = isOnScreen
        newChat.isSceneActive = scenePhase == .active
        // Subscribe before refreshing and loading: the stream buffers, so a `live` event
        // that arrives meanwhile is kept and applied after the refresh and load finish,
        // never missed and never overwritten by the refresh's seed.
        let events = session.events()
        if existing != nil {
            await refreshLive(newChat)
        }
        await newChat.load(client: client)
        for await event in events {
            await newChat.apply(event, client: client)
        }
    }

    /// Re-fetches the current live state from the server, so a bot that finished while this
    /// chat was off screen no longer shows "Working…", and one that started does. The list
    /// data can be stale; only the fresh response is authoritative. Called at most once per
    /// appearance: `onAppear` and `setUp` can both ask for it on the same appearance.
    private func refreshLive(_ chat: ChatModel) async {
        guard !hasRefreshedLive else { return }
        hasRefreshedLive = true
        guard let client = currentClient() else { return }
        // A `live` event applied after the request started is newer than the list data, so
        // the slow response must not overwrite it with a seed.
        let liveEventsBefore = chat.liveEventCount
        do {
            if target.channelId != nil {
                let channels = try await client.channels()
                guard chat.liveEventCount == liveEventsBefore else { return }
                chat.seed(live: channels.first { $0.thread.id == botId }?.thread.live)
            } else {
                let response = try await client.bots()
                guard chat.liveEventCount == liveEventsBefore else { return }
                chat.seed(live: response.live.first { $0.botId == botId })
            }
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            // A failed refresh keeps the last known state; the next `live` event corrects it.
        }
    }

    private func send(chat: ChatModel) async {
        guard !isSending, !attachments.hasLoadingChip, !attachments.hasBlockingChip else { return }
        guard let client = currentClient() else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let fileIds = attachments.fileIds
        guard !text.isEmpty || !fileIds.isEmpty else { return }
        let sentChipIDs = Set(attachments.chips.compactMap { $0.attachment?.id != nil ? $0.id : nil })
        attachments.message = nil
        isSending = true
        defer { isSending = false }
        do {
            try await chat.send(client: client, text: text, fileIds: fileIds)
            draft = ""
            attachments.clearAfterSend(sentChipIDs: sentChipIDs)
            chat.error = nil
        } catch is CancellationError {
            attachments.markPossiblySent(sentChipIDs: sentChipIDs)
        } catch let error as TaskbotError {
            if Task.isCancelled { return }
            switch error {
            case .unauthorized:
                session.handleUnauthorized()
            case .transport, .decoding:
                // The message may or may not have been written: the chips are never deleted now.
                attachments.markPossiblySent(sentChipIDs: sentChipIDs)
                chat.error = ChatErrorText.describe(error)
            case .server(let code, _) where code >= 500:
                // A server failure leaves the message possibly written: the chips stay undeletable.
                attachments.markPossiblySent(sentChipIDs: sentChipIDs)
                chat.error = ChatErrorText.describe(error)
            default:
                chat.error = ChatErrorText.describe(error)
            }
        } catch {
            if Task.isCancelled { return }
            attachments.markPossiblySent(sentChipIDs: sentChipIDs)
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
        } catch is CancellationError {
            return
        } catch let error as TaskbotError {
            if Task.isCancelled { return }
            if case .unauthorized = error {
                session.handleUnauthorized()
            } else {
                channelError = ChatErrorText.describe(error)
            }
        } catch {
            if Task.isCancelled { return }
            channelError = ChatErrorText.describe(error)
        }
    }

    private func startFresh() async {
        guard let client = currentClient(), let chat else { return }
        do {
            try await client.freshConversation(botId: botId)
            await chat.reset(client: client)
            chat.error = nil
        } catch is CancellationError {
            return
        } catch let error as TaskbotError {
            if Task.isCancelled { return }
            if case .unauthorized = error {
                session.handleUnauthorized()
            } else {
                channelError = ChatErrorText.describe(error)
            }
        } catch {
            if Task.isCancelled { return }
            channelError = "Could not start a new conversation."
        }
    }

    private func deleteGroup() async {
        guard let client = currentClient() else { return }
        do {
            try await client.deleteGroup(id: botId)
            await model.reload(client: client)
            dismiss()
        } catch is CancellationError {
            return
        } catch let error as TaskbotError {
            if Task.isCancelled { return }
            if case .unauthorized = error {
                session.handleUnauthorized()
            } else if case .conflict(let message) = error {
                channelError = message
            } else {
                channelError = ChatErrorText.describe(error)
            }
        } catch {
            if Task.isCancelled { return }
            channelError = "Could not delete the group."
        }
    }

    private func delete() async {
        guard let client = currentClient(), let channel = resolvedChannel else { return }
        do {
            try await client.deleteChannel(id: channel.id)
            await model.reload(client: client)
            dismiss()
        } catch is CancellationError {
            return
        } catch let error as TaskbotError {
            if Task.isCancelled { return }
            if case .unauthorized = error {
                session.handleUnauthorized()
            } else if case .conflict(let message) = error {
                channelError = message
            } else {
                channelError = ChatErrorText.describe(error)
            }
        } catch {
            if Task.isCancelled { return }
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
