import SwiftUI
import TaskbotKit

/// Renders one transcript row: a message bubble, a folded step, or a card.
struct ChatRowView: View {
    let row: Row
    let chat: ChatModel
    let session: AppSession
    @Binding var answerText: String
    @Binding var isAnswering: Bool
    let channel: Channel?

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
            secondaryLabel("Connect \(card.toolkitName)")
        case .draftCard(let card):
            secondaryLabel("Draft \(card.channel.rawValue) to \(card.to)")
        case .loginCard(let card):
            secondaryLabel("Sign in to \(card.site)")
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
                    } else {
                        Text(body.text)
                            .font(.body)
                            .foregroundStyle(Theme.textPrimary)
                            .padding(Spacing.m)
                            .background(Theme.link.opacity(0.15), in: RoundedRectangle(cornerRadius: Radii.medium))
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

    @ViewBuilder
    private func bubbleContent(_ body: MessageBody) -> some View {
        if let streaming = body.streaming, streaming {
            HStack(spacing: Spacing.xs) {
                Text(body.text)
                    .font(.body)
                    .foregroundStyle(Theme.textPrimary)
                Text("…")
                    .font(.footnote)
                    .foregroundStyle(Theme.textTertiary)
            }
            .padding(Spacing.m)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.medium))
        } else {
            Text(body.text)
                .font(.body)
                .foregroundStyle(Theme.textPrimary)
                .padding(Spacing.m)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.medium))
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

    @ViewBuilder
    private func approvalCard(_ card: ApprovalCard) -> some View {
        VStack(alignment: .leading, spacing: Spacing.m) {
            Text("Needs your approval")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.textPrimary)
            if card.status == .pending {
                Button("Review in Needs you") {
                    session.pendingLink = PushLink(kind: .inbox, id: "")
                }
                .font(.footnote)
                .foregroundStyle(Theme.link)
            } else {
                Text(card.title)
                    .font(.footnote)
                    .foregroundStyle(Theme.textTertiary)
            }
        }
        .padding(Spacing.m)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.medium))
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
                            .disabled(isAnswering)
                        }
                    }
                }
                HStack(spacing: Spacing.s) {
                    TextField("Your answer", text: $answerText)
                        .textFieldStyle(.plain)
                        .disabled(isAnswering)
                        .padding(Spacing.s)
                        .background(Theme.background, in: RoundedRectangle(cornerRadius: Radii.small))
                        .overlay(
                            RoundedRectangle(cornerRadius: Radii.small)
                                .stroke(Theme.border, lineWidth: 1)
                        )
                    Button("Send") {
                        Task {
                            await answerQuestion(card, with: answerText)
                        }
                    }
                    .font(.footnote)
                    .foregroundStyle(Theme.link)
                    .disabled(isAnswering || answerText.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                Button("Dismiss") {
                    guard let client else { return }
                    Task {
                        await chat.dismiss(client: client, seq: row.seq)
                    }
                }
                .font(.footnote)
                .foregroundStyle(Theme.textTertiary)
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
        guard !isAnswering else { return }
        guard case .signedIn(let client) = session.state else { return }
        isAnswering = true
        defer { isAnswering = false }
        do {
            try await chat.answer(client: client, seq: row.seq, answer: answer)
            answerText = ""
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                session.handleUnauthorized()
            } else {
                chat.error = ChatErrorText.describe(error)
            }
        } catch {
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
    let answerText = Binding.constant("")
    return ChatRowView(row: row, chat: chat, session: AppSession(), answerText: answerText, isAnswering: .constant(false), channel: nil)
}
