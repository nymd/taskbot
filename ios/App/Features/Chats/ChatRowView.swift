import SwiftUI
import TaskbotKit

/// Renders one transcript row: a message bubble, a folded step, or a card.
struct ChatRowView: View {
    let row: Row
    let chat: ChatModel
    let session: AppSession
    @Binding var isAnswering: Bool
    let channel: Channel?

    @Environment(\.openURL) private var openURL
    @State private var isResolvingLogin = false
    /// Guards the connect card's Dismiss so two taps do not enqueue two turns.
    @State private var isDismissing = false

    /// The server addresses cards by seq, so a card from an older conversation would act on
    /// whatever row holds that seq now. Its controls stay disabled until the generations match.
    private var isStale: Bool {
        chat.generation != row.generation
    }

    var body: some View {
        switch row.body {
        case .message(let body):
            messageBubble(body)
        case .toolCall(let call):
            toolCallRow(call)
        case .approvalCard(let card):
            approvalCard(card)
        case .questionCard(let card):
            questionCard(card)
        case .connectCard(let card):
            connectCard(card)
        case .draftCard(let card):
            secondaryLabel("Draft \(card.channel.rawValue) to \(card.to)")
        case .loginCard(let card):
            loginCard(card)
        case .unknownCard:
            secondaryLabel("Unsupported card")
        case .event(let body):
            eventRow(body)
        case .notice(let body):
            noticeRow(body)
        case .unknown:
            EmptyView()
        }
    }

    @ViewBuilder
    private func messageBubble(_ body: MessageBody) -> some View {
        if body.role == .user, body.from == nil {
            HStack {
                Spacer()
                VStack(alignment: .trailing, spacing: Spacing.xs) {
                    if let streaming = body.streaming, streaming {
                        Text(body.text)
                            .font(.body)
                            .foregroundStyle(Theme.textPrimary)
                            .padding(Spacing.m)
                            .background(Theme.link.opacity(0.15), in: RoundedRectangle(cornerRadius: Radii.medium))
                        Text("…")
                            .font(.footnote)
                            .foregroundStyle(Theme.textTertiary)
                    } else if !body.text.isEmpty || (body.attachments?.isEmpty != true) {
                        VStack(alignment: .trailing, spacing: Spacing.xs) {
                            if !body.text.isEmpty {
                                Text(body.text)
                                    .font(.body)
                                    .foregroundStyle(Theme.textPrimary)
                                    .padding(Spacing.m)
                                    .background(Theme.link.opacity(0.15), in: RoundedRectangle(cornerRadius: Radii.medium))
                            }
                            attachmentsView(body.attachments)
                        }
                    }
                }
            }
        } else {
            HStack(alignment: .top, spacing: Spacing.s) {
                if let from = body.from {
                    BotIcon(shape: .unknown, color: .unknown, size: 24)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: Spacing.xs) {
                        Text(from.name)
                            .font(.caption)
                            .foregroundStyle(Theme.textTertiary)
                        bubbleContent(body)
                    }
                } else {
                    bubbleContent(body)
                }
                Spacer()
            }
        }
    }

    /// The files a message carries: the name and the server's summary of each.
    @ViewBuilder
    private func attachmentsView(_ attachments: [TaskbotKit.Attachment]?) -> some View {
        if let attachments, !attachments.isEmpty {
            VStack(alignment: .leading, spacing: Spacing.xs) {
                ForEach(attachments) { attachment in
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: Spacing.xs) {
                            Image(systemName: "paperclip")
                                .font(.caption2)
                                .foregroundStyle(Theme.textTertiary)
                            Text(attachment.name)
                                .font(.footnote)
                                .foregroundStyle(Theme.textPrimary)
                                .lineLimit(1)
                        }
                        if let summary = attachment.summary, !summary.isEmpty {
                            Text(summary)
                                .font(.caption)
                                .foregroundStyle(Theme.textSecondary)
                        }
                    }
                    .padding(Spacing.s)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.small))
                    .overlay(
                        RoundedRectangle(cornerRadius: Radii.small)
                            .stroke(Theme.border, lineWidth: 1)
                    )
                }
            }
        }
    }

    /// Assistant messages are Markdown with their citations; the user's own text stays plain.
    @ViewBuilder
    private func bubbleContent(_ body: MessageBody) -> some View {
        let streaming = body.streaming == true
        VStack(alignment: .leading, spacing: Spacing.s) {
            if !body.text.isEmpty || !(body.attachments?.isEmpty == true) {
                HStack(spacing: Spacing.xs) {
                    if !body.text.isEmpty {
                        Text(inlineMarkdown(body.text))
                            .font(.body)
                            .foregroundStyle(Theme.textPrimary)
                            .textSelection(.enabled)
                    }
                    if streaming {
                        Text("…")
                            .font(.footnote)
                            .foregroundStyle(Theme.textTertiary)
                    }
                }
            }
            if !streaming {
                attachmentsView(body.attachments)
            }
            if !streaming, let citations = body.citations, !citations.isEmpty {
                citationsView(citations)
            }
        }
        .padding(Spacing.m)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.medium))
    }

    /// Inline Markdown only, so a message's line breaks survive; text that will not parse is
    /// shown as it is.
    private func inlineMarkdown(_ text: String) -> AttributedString {
        if let attributed = try? AttributedString(
            markdown: text,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            return attributed
        }
        return AttributedString(text)
    }

    /// The sources an assistant message cites; each opens in the browser.
    @ViewBuilder
    private func citationsView(_ citations: [MessageCitation]) -> some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            ForEach(Array(citations.enumerated()), id: \.offset) { _, citation in
                Button {
                    if let url = URL(string: citation.url) {
                        openURL(url)
                    }
                } label: {
                    Text(citation.title?.isEmpty == false ? citation.title! : citation.url)
                        .font(.footnote)
                        .foregroundStyle(Theme.link)
                        .lineLimit(1)
                }
                .buttonStyle(.plain)
            }
        }
    }

    @ViewBuilder
    private func toolCallRow(_ call: ToolCallBody) -> some View {
        Text(call.label)
            .font(.footnote)
            .foregroundStyle(Theme.textTertiary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func eventRow(_ body: EventBody) -> some View {
        Text(body.text)
            .font(.footnote)
            .foregroundStyle(Theme.textTertiary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func noticeRow(_ body: NoticeBody) -> some View {
        Text(body.text)
            .font(.footnote)
            .foregroundStyle(Theme.textSecondary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func secondaryLabel(_ text: String) -> some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(Theme.textTertiary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// A connect card: the app is linked on the web, and a pending card can be dismissed.
    @ViewBuilder
    private func connectCard(_ card: ConnectCard) -> some View {
        VStack(alignment: .leading, spacing: Spacing.m) {
            Text("Connect \(card.toolkitName)")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.textPrimary)
            Text("Connect apps on the web.")
                .font(.footnote)
                .foregroundStyle(Theme.textSecondary)
            if card.status == .pending {
                Button("Dismiss") {
                    guard !isDismissing, !isStale else { return }
                    guard let client else { return }
                    isDismissing = true
                    Task {
                        defer { isDismissing = false }
                        await chat.dismiss(client: client, seq: row.seq)
                    }
                }
                .font(.footnote)
                .foregroundStyle(Theme.textTertiary)
                .disabled(isDismissing || isStale)
            }
        }
        .padding(Spacing.m)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.medium))
    }

    /// A login wait card: open waits offer Done and Cancel, closed waits show their outcome.
    @ViewBuilder
    private func loginCard(_ card: LoginCard) -> some View {
        VStack(alignment: .leading, spacing: Spacing.m) {
            Text("Sign in to \(card.site)")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.textPrimary)
            if !card.reason.isEmpty {
                Text(card.reason)
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            }
            if card.status == .open {
                HStack(spacing: Spacing.s) {
                    SecondaryButton(title: "Cancel", enabled: !isResolvingLogin && !isStale) {
                        Task {
                            await resolveLogin(card, done: false)
                        }
                    }
                    PrimaryButton(title: "Done", enabled: !isResolvingLogin && !isStale) {
                        Task {
                            await resolveLogin(card, done: true)
                        }
                    }
                }
            } else {
                Text(loginOutcome(card.status))
                    .font(.footnote)
                    .foregroundStyle(Theme.textTertiary)
            }
        }
        .padding(Spacing.m)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.medium))
    }

    private func loginOutcome(_ status: LoginCard.Status) -> String {
        switch status {
        case .done: return "Signed in"
        case .cancelled: return "Sign-in cancelled"
        case .unknown: return ""
        case .open: return ""
        }
    }

    private func resolveLogin(_ card: LoginCard, done: Bool) async {
        guard !isResolvingLogin, !isStale else { return }
        guard case .signedIn(let client) = session.state else { return }
        isResolvingLogin = true
        defer { isResolvingLogin = false }
        do {
            if done {
                try await client.loginWaitDone(waitId: card.waitId)
            } else {
                try await client.loginWaitCancel(waitId: card.waitId)
            }
            await chat.load(client: client)
        } catch is CancellationError {
            return
        } catch let error as TaskbotError {
            if Task.isCancelled { return }
            if case .unauthorized = error {
                session.handleUnauthorized()
            } else {
                chat.error = ChatErrorText.describe(error)
            }
        } catch {
            if Task.isCancelled { return }
            chat.error = "Could not update the sign-in."
        }
    }

    @ViewBuilder
    private func approvalCard(_ card: ApprovalCard) -> some View {
        if card.status == .pending {
            VStack(alignment: .leading, spacing: Spacing.m) {
                Text("Needs your approval")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.textPrimary)
                Button("Review in Needs you") {
                    session.selectedTab = .needsYou
                }
                .font(.footnote)
                .foregroundStyle(Theme.link)
            }
            .padding(Spacing.m)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.medium))
        } else {
            secondaryLabel(card.title)
        }
    }

    @ViewBuilder
    private func questionCard(_ card: QuestionCard) -> some View {
        VStack(alignment: .leading, spacing: Spacing.m) {
            Text(card.question)
                .font(.subheadline)
                .foregroundStyle(Theme.textPrimary)
            if card.status == .pending {
                if !card.options.isEmpty {
                    VStack(alignment: .leading, spacing: Spacing.s) {
                        ForEach(card.options, id: \.self) { option in
                            Button(option) {
                                Task {
                                    await answerQuestion(card, with: option)
                                }
                            }
                            .font(.footnote)
                            .foregroundStyle(Theme.link)
                            .disabled(isAnswering || isStale)
                        }
                    }
                }
                HStack(spacing: Spacing.s) {
                    TextField("Your answer", text: Binding(
                        get: { chat.answerText(for: row.seq) },
                        set: { chat.setAnswerText($0, for: row.seq) }
                    ))
                        .textFieldStyle(.plain)
                        .disabled(isAnswering || isStale)
                        .padding(Spacing.s)
                        .background(Theme.background, in: RoundedRectangle(cornerRadius: Radii.small))
                        .overlay(
                            RoundedRectangle(cornerRadius: Radii.small)
                                .stroke(Theme.border, lineWidth: 1)
                        )
                    Button("Send") {
                        let answer = chat.answerText(for: row.seq)
                        Task {
                            await answerQuestion(card, with: answer)
                        }
                    }
                    .font(.footnote)
                    .foregroundStyle(Theme.link)
                    .disabled(isAnswering || isStale || chat.answerText(for: row.seq).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                Button("Dismiss") {
                    guard let client else { return }
                    Task {
                        await chat.dismiss(client: client, seq: row.seq)
                    }
                }
                .font(.footnote)
                .foregroundStyle(Theme.textTertiary)
                .disabled(isStale)
            } else {
                Text(card.answer ?? card.question)
                    .font(.footnote)
                    .foregroundStyle(Theme.textTertiary)
            }
        }
        .padding(Spacing.m)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.medium))
    }

    private func answerQuestion(_ card: QuestionCard, with answer: String) async {
        guard !isAnswering, !isStale else { return }
        guard case .signedIn(let client) = session.state else { return }
        isAnswering = true
        defer { isAnswering = false }
        do {
            try await chat.answer(client: client, seq: row.seq, answer: answer)
            chat.setAnswerText("", for: row.seq)
            chat.error = nil
        } catch is CancellationError {
            return
        } catch let error as TaskbotError {
            if Task.isCancelled { return }
            if case .unauthorized = error {
                session.handleUnauthorized()
            } else {
                chat.error = ChatErrorText.describe(error)
            }
        } catch {
            if Task.isCancelled { return }
            chat.error = "Could not send the answer."
        }
    }

    private var client: TaskbotClient? {
        if case .signedIn(let client) = session.state { return client }
        return nil
    }
}

#Preview("ChatRowView") {
    let stubClient = TaskbotClient(baseURL: URL(string: "https://example.com")!, token: "stub")
    let row = Row(
        botId: "stub",
        generation: 1,
        seq: 1,
        updatedSeq: 1,
        kind: .message,
        body: .message(MessageBody(role: .assistant, text: "Hello")),
        createdAt: 1234567890
    )
    let chat = ChatModel(botId: "stub")
    return ChatRowView(row: row, chat: chat, session: AppSession(), isAnswering: .constant(false), channel: nil)
}
