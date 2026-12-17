import SwiftUI
import TaskbotKit

/// The task detail screen: header, thread, draft cards and the reply composer.
struct TaskDetailView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss

    let taskID: String
    let model: TasksModel

    @State private var detail = TaskDetailModel()
    @State private var replyText = ""
    @State private var attachments = AttachmentsModel()
    @State private var showsPhotosPicker = false
    @State private var showsFileImporter = false
    @State private var sendTapCount = 0
    @State private var startTapCount = 0
    @State private var isStarting = false
    @State private var showDeleteConfirm = false
    @State private var actionError: String?

    /// The invisible marker at the thread's end that auto-scroll targets.
    private static let threadBottomAnchor = "taskThreadBottom"

    private var task: TaskItem? { model.task(id: taskID) }

    /// The text of the last thread row, so streaming growth also triggers auto-scroll.
    private var lastRowText: String {
        detail.rows.last.flatMap { row -> String? in
            if case .message(let body) = row.body { return body.text }
            return nil
        } ?? ""
    }

    var body: some View {
        Group {
            if let task {
                detailContent(task)
            } else {
                EmptyStateView(
                    symbol: "exclamationmark.triangle",
                    title: "Task not found.",
                    message: nil
                )
            }
        }
        .background(Theme.background)
        .navigationTitle(task?.title ?? "Task")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    completeTask()
                } label: {
                    Image(systemName: "checkmark")
                }
                .disabled(task?.state == .done)
                .accessibilityLabel("Mark resolved")
            }
            ToolbarItem(placement: .topBarTrailing) {
                moreMenu
            }
        }
        .confirmationDialog(
            "Delete this task?",
            isPresented: $showDeleteConfirm,
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                deleteTask()
            }
            Button("Cancel", role: .cancel) { }
        } message: {
            if let task {
                Text(task.title)
            }
        }
        .alert(
            "Task",
            isPresented: Binding(get: { actionError != nil }, set: { if !$0 { actionError = nil } }),
            presenting: actionError
        ) { _ in
            Button("OK", role: .cancel) { actionError = nil }
        } message: {
            Text($0)
        }
        .task(id: task?.threadBotId) {
            await configureAndLoad()
        }
        .onChange(of: task?.state) { _, _ in
            detail.setTaskWorking(task?.state == .working)
        }
        .task(id: session.isSignedIn) {
            await listenToEvents()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await detail.refreshTask() }
            }
        }
        .onAppear {
            Task { await detail.refreshTask() }
            if let client = currentClient() {
                attachments.configure(client: client)
            }
            attachments.resumePollingIfNeeded()
        }
        .onDisappear {
            detail.stopPolling()
            attachments.stopPolling()
        }
    }

    private func currentClient() -> TaskbotClient? {
        guard case .signedIn(let client) = session.state else { return nil }
        return client
    }

    // MARK: - content

    @ViewBuilder
    private func detailContent(_ task: TaskItem) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: Spacing.l) {
                    headerBlock(task)

                    if detail.isLoading && detail.rows.isEmpty && detail.drafts.isEmpty {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, Spacing.l)
                            .accessibilityLabel("Loading task")
                    }

                    if let rowsError = detail.rowsError {
                        Text(rowsError)
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                    }
                    if let draftsError = detail.draftsError {
                        Text(draftsError)
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                    }

                    if hasThread(task) {
                        TaskThreadView(rows: detail.rows)
                    }

                    ForEach(detail.liveDrafts, id: \.id) { draft in
                        DraftCardView(
                            draft: draft,
                            reloadCount: detail.reloadCount,
                            onAdopt: { updated in
                                detail.adopt(updated)
                            },
                            onChanged: {
                                await detail.reloadDrafts()
                            }
                        )
                    }

                    Color.clear
                        .frame(height: 1)
                        .id(Self.threadBottomAnchor)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(Spacing.l)
            }
            .onAppear {
                proxy.scrollTo(Self.threadBottomAnchor, anchor: .bottom)
            }
            .onChange(of: detail.rows.count) { _, _ in
                proxy.scrollTo(Self.threadBottomAnchor, anchor: .bottom)
            }
            .onChange(of: lastRowText) { _, _ in
                proxy.scrollTo(Self.threadBottomAnchor, anchor: .bottom)
            }
            .refreshable {
                await detail.refreshTask()
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            composerOrStart(task)
        }
    }

    @ViewBuilder
    private func headerBlock(_ task: TaskItem) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            Text(task.title)
                .font(.title.bold())
                .foregroundStyle(Theme.textPrimary)
                .textSelection(.enabled)
                .accessibilityAddTraits(.isHeader)

            let description = task.description.isEmpty ? task.note : task.description
            if !description.isEmpty {
                Text(description)
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                    .textSelection(.enabled)
            }

            metaRow(task)
        }
    }

    private func metaRow(_ task: TaskItem) -> some View {
        HStack(spacing: Spacing.s) {
            statusLabel(task.state)
            if let dueAt = task.dueAt {
                Text("Due \(shortDueDate(dueAt))")
            }
            Text(updatedLabel(task.updatedAt))
            Menu {
                Button {
                    setArea(nil)
                } label: {
                    Label("No area", systemImage: task.area == nil ? "checkmark" : "circle")
                }
                Button {
                    setArea(.work)
                } label: {
                    Label("Work", systemImage: task.area == .work ? "checkmark" : "circle")
                }
                Button {
                    setArea(.personal)
                } label: {
                    Label("Personal", systemImage: task.area == .personal ? "checkmark" : "circle")
                }
            } label: {
                AreaTag(area: task.area)
            }
            .fixedSize()
        }
        .font(.footnote)
        .foregroundStyle(Theme.textSecondary)
    }

    @ViewBuilder
    private func statusLabel(_ state: TaskState) -> some View {
        switch state {
        case .ready:
            Text("Ready for review").foregroundStyle(Theme.ready)
        case .needsInput:
            Text("Waiting on you").foregroundStyle(taskNeedsAmber)
        case .working:
            Text("Working").foregroundStyle(Theme.link)
        case .todo:
            Text("Not started")
        case .done:
            Text("Resolved")
        case .unknown:
            EmptyView()
        }
    }

    private var moreMenu: some View {
        Menu {
            Button(role: .destructive) {
                showDeleteConfirm = true
            } label: {
                Label("Delete task", systemImage: "trash")
            }
        } label: {
            Image(systemName: "ellipsis")
        }
        .accessibilityLabel("More actions")
    }

    // MARK: - composer

    @ViewBuilder
    private func composerOrStart(_ task: TaskItem) -> some View {
        VStack(spacing: Spacing.xs) {
            if let replyError = detail.replyError {
                Text(replyError)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Spacing.l)
            }
            if task.state == .todo && !hasThread(task) {
                PrimaryButton(title: "Start", enabled: !isStarting) {
                    startTapCount += 1
                    startTask()
                }
                .padding(Spacing.l)
                .background(Theme.background)
                .sensoryFeedback(.impact, trigger: startTapCount)
            } else {
                replyComposer
                    .padding(.horizontal, Spacing.l)
                    .padding(.vertical, Spacing.s)
                    .background(Theme.surface)
            }
        }
    }

    private var replyComposer: some View {
        VStack(spacing: Spacing.xs) {
            AttachmentsComposer(
                model: attachments,
                clientProvider: { currentClient() },
                isSending: detail.isSendingReply,
                showsPhotosPicker: $showsPhotosPicker,
                showsFileImporter: $showsFileImporter
            )
            HStack(alignment: .bottom, spacing: Spacing.s) {
                attachmentMenu
                TextField("Reply", text: $replyText, axis: .vertical)
                    .lineLimit(1...5)
                    .disabled(detail.isSendingReply)
                    .accessibilityLabel("Reply to task")
                Button {
                    sendTapCount += 1
                    sendReply()
                } label: {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.system(size: 28))
                        .foregroundStyle(canSendReply ? Theme.link : Theme.textTertiary)
                }
                .buttonStyle(.plain)
                .disabled(!canSendReply)
                .accessibilityLabel("Send reply")
            }
        }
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
                .foregroundStyle(canAttachAttachments ? Theme.link : Theme.textTertiary)
        }
        .buttonStyle(.borderless)
        .disabled(!canAttachAttachments)
        .accessibilityLabel("Attach a file")
    }

    private var canSendReply: Bool {
        !detail.isSendingReply
            && !attachments.hasLoadingChip
            && !attachments.hasBlockingChip
            && (!replyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.fileIds.isEmpty)
    }

    private var canAttachAttachments: Bool {
        !detail.isSendingReply && attachments.remainingRoom > 0
    }

    // MARK: - actions

    private func configureAndLoad() async {
        guard case .signedIn(let client) = session.state else { return }
        detail.onUnauthorized = { session.handleUnauthorized() }
        detail.configure(client: client, taskID: taskID, threadBotId: task?.threadBotId, tasksModel: model)
        detail.setTaskWorking(task?.state == .working)
        await detail.loadAll()
    }

    private func listenToEvents() async {
        guard case .signedIn = session.state else { return }
        for await event in session.events() {
            if case .tasks = event {
                await detail.refreshTask()
            }
        }
    }

    private func sendReply() {
        guard !detail.isSendingReply, !attachments.hasLoadingChip, !attachments.hasBlockingChip else { return }
        let text = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
        let fileIds = attachments.fileIds
        guard !text.isEmpty || !fileIds.isEmpty else { return }
        let sentChipIDs = Set(attachments.chips.compactMap { $0.attachment?.id != nil ? $0.id : nil })
        attachments.message = nil
        Task {
            switch await detail.sendReply(text, fileIds: fileIds) {
            case .success:
                replyText = ""
                attachments.clearAfterSend(sentChipIDs: sentChipIDs)
            case .possiblySent:
                // The reply may or may not have been written: never delete the chips' files.
                attachments.markPossiblySent(sentChipIDs: sentChipIDs)
            case .failed, .refused:
                break
            }
        }
    }

    private func startTask() {
        guard !isStarting else { return }
        isStarting = true
        Task {
            defer { isStarting = false }
            do {
                _ = try await model.start(id: taskID)
                actionError = nil
            } catch is CancellationError {
            } catch {
                actionError = TasksModel.errorMessage(from: error, fallback: "Couldn't start the task.")
                detail.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    private func completeTask() {
        Task {
            do {
                try await model.complete(id: taskID)
                actionError = nil
            } catch is CancellationError {
            } catch {
                actionError = TasksModel.errorMessage(from: error, fallback: "Could not mark the task resolved.")
                detail.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    private func deleteTask() {
        Task {
            do {
                try await model.delete(id: taskID)
                actionError = nil
                dismiss()
            } catch is CancellationError {
            } catch {
                actionError = TasksModel.errorMessage(from: error, fallback: "Could not delete the task.")
                detail.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    private func setArea(_ area: Area?) {
        Task {
            do {
                try await model.setArea(id: taskID, area: area)
                actionError = nil
            } catch is CancellationError {
            } catch {
                actionError = TasksModel.errorMessage(from: error, fallback: "Could not change the area.")
                detail.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    private func hasThread(_ task: TaskItem) -> Bool {
        if let threadBotId = task.threadBotId, !threadBotId.isEmpty { return true }
        return false
    }

    private func updatedLabel(_ updatedAt: Int) -> String {
        "Updated \(Formatting.relativeShort(updatedAt))"
    }

    /// "Dec 20"-style: short month and day, no year and no time.
    private func shortDueDate(_ milliseconds: Int) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(milliseconds) / 1000)
        return date.formatted(.dateTime.month(.abbreviated).day())
    }
}

/// Amber for "waiting on you": the shell has no amber, so a private constant in the same family.
private let taskNeedsAmber = Color(uiColor: UIColor { trait in
    trait.userInterfaceStyle == .dark
        ? UIColor(red: 0xF0 / 255, green: 0xA7 / 255, blue: 0x3C / 255, alpha: 1)
        : UIColor(red: 0xD9 / 255, green: 0x77 / 255, blue: 0x06 / 255, alpha: 1)
})

/// Stub task for the preview; no network.
@MainActor
private enum TaskDetailPreviewStub {
    static func model() -> TasksModel {
        let model = TasksModel()
        let now = Int(Date().timeIntervalSince1970 * 1000)
        model.replace(TaskItem(
            id: "t1", botId: "b1", title: "Quarterly report", state: .ready,
            note: "The bot drafted the quarterly report from the spreadsheet.",
            area: .work, updatedAt: now - 7_200_000, summary: "Waiting for your review"
        ))
        return model
    }
}

#Preview {
    NavigationStack {
        TaskDetailView(taskID: "t1", model: TaskDetailPreviewStub.model())
    }
    .environment(AppSession())
}
