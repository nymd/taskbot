import SwiftUI
import GrokbotKit

/// Read-only rendering of the task thread: messages, tool calls, cards, events and notices.
struct TaskThreadView: View {
    let rows: [Row]

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.m) {
            ForEach(rows, id: \.seq) { row in
                threadRow(row)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func threadRow(_ row: Row) -> some View {
        switch row.body {
        case .message(let body):
            ThreadMessageRow(message: body)
        case .toolCall(let body):
            ThreadToolCallRow(call: body)
        case .approvalCard(let card):
            ThreadApprovalCardRow(card: card)
        case .questionCard(let card):
            ThreadQuestionCardRow(card: card)
        case .connectCard(let card):
            ThreadConnectCardRow(card: card)
        case .draftCard(let card):
            ThreadDraftCardRow(card: card)
        case .loginCard(let card):
            ThreadLoginCardRow(card: card)
        case .unknownCard:
            ThreadCardPlaceholderRow(title: "Unsupported card")
        case .event(let body):
            ThreadEventRow(event: body)
        case .notice(let body):
            ThreadNoticeRow(notice: body)
        case .unknown(let type):
            Text("Unsupported message type: \(type)")
                .font(.footnote)
                .foregroundStyle(Theme.textTertiary)
        }
    }
}

// MARK: - messages

private struct ThreadMessageRow: View {
    let message: MessageBody

    var body: some View {
        if message.role == .user {
            userBubble
        } else {
            assistantBubble
        }
    }

    private var userBubble: some View {
        HStack {
            Spacer(minLength: Spacing.xl)
            VStack(alignment: .trailing, spacing: Spacing.xs) {
                if let from = message.from {
                    Text("via \(from.name)")
                        .font(.caption2)
                        .foregroundStyle(Theme.textTertiary)
                }
                Text(message.text)
                    .font(.body)
                    .foregroundStyle(Theme.textPrimary)
                    .textSelection(.enabled)
                    .padding(Spacing.m)
                    .background(Theme.link.opacity(0.14), in: RoundedRectangle(cornerRadius: Radii.medium))
                citations
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("You: \(message.text)")
    }

    private var assistantBubble: some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            HStack(spacing: Spacing.xs) {
                if let from = message.from {
                    Text("via \(from.name)")
                        .font(.caption2)
                        .foregroundStyle(Theme.textTertiary)
                }
                if message.streaming == true {
                    ProgressView()
                        .controlSize(.mini)
                        .accessibilityLabel("Still writing")
                }
            }
            Text(message.text)
                .font(.body)
                .foregroundStyle(Theme.textPrimary)
                .textSelection(.enabled)
            citations
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Task update: \(message.text)")
    }

    @ViewBuilder
    private var citations: some View {
        if let citations = message.citations, !citations.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(citations, id: \.url) { citation in
                    if let destination = URL(string: citation.url) {
                        Link(citation.title ?? citation.url, destination: destination)
                            .font(.caption)
                    } else {
                        Text(citation.title ?? citation.url)
                            .font(.caption)
                            .foregroundStyle(Theme.textTertiary)
                    }
                }
            }
        }
    }
}

// MARK: - tool calls

private struct ThreadToolCallRow: View {
    let call: ToolCallBody

    var body: some View {
        HStack(spacing: Spacing.s) {
            statusGlyph
            Text(call.label)
                .font(.footnote)
                .foregroundStyle(Theme.textSecondary)
        }
        .accessibilityLabel("\(call.label), \(statusText)")
    }

    @ViewBuilder
    private var statusGlyph: some View {
        switch call.status {
        case .running:
            ProgressView()
                .controlSize(.mini)
        case .done:
            Image(systemName: "checkmark.circle")
                .font(.system(size: 13))
                .foregroundStyle(Theme.ready)
        case .error:
            Image(systemName: "xmark.circle")
                .font(.system(size: 13))
                .foregroundStyle(Theme.danger)
        case .awaitingApproval:
            Image(systemName: "circle")
                .font(.system(size: 13))
                .foregroundStyle(Theme.link)
        case .denied:
            Image(systemName: "xmark.circle")
                .font(.system(size: 13))
                .foregroundStyle(Theme.textTertiary)
        case .unknown:
            Image(systemName: "circle")
                .font(.system(size: 13))
                .foregroundStyle(Theme.textTertiary)
        }
    }

    private var statusText: String {
        switch call.status {
        case .running: return "running"
        case .done: return "done"
        case .error: return "failed"
        case .awaitingApproval: return "waiting for approval"
        case .denied: return "denied"
        case .unknown: return "unknown"
        }
    }
}

// MARK: - cards

private struct ThreadCardRow<Content: View>: View {
    let title: String
    let detail: String?
    let status: String
    let content: Content

    init(title: String, detail: String? = nil, status: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.detail = detail
        self.status = status
        self.content = content()
    }

    var body: some View {
        Card {
            VStack(alignment: .leading, spacing: Spacing.xs) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.textPrimary)
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                }
                content
                if !status.isEmpty {
                    Text(status)
                        .font(.caption)
                        .foregroundStyle(Theme.textTertiary)
                }
            }
        }
    }
}

private struct ThreadApprovalCardRow: View {
    let card: ApprovalCard

    var body: some View {
        ThreadCardRow(title: card.title, detail: card.detail, status: statusText) {
            EmptyView()
        }
    }

    private var statusText: String {
        switch card.status {
        case .pending: return "Waiting for approval"
        case .allowed: return "Allowed"
        case .always: return "Always allowed"
        case .denied: return "Denied"
        case .expired: return "Expired"
        case .unknown: return ""
        }
    }
}

private struct ThreadQuestionCardRow: View {
    let card: QuestionCard

    var body: some View {
        ThreadCardRow(title: card.question, detail: nil, status: statusText) {
            ForEach(card.options, id: \.self) { option in
                Text(option)
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            }
            if let answer = card.answer, !answer.isEmpty {
                Text("Answered: \(answer)")
                    .font(.footnote)
                    .foregroundStyle(Theme.ready)
            }
        }
    }

    private var statusText: String {
        switch card.status {
        case .pending: return "Waiting for an answer"
        case .answered: return "Answered"
        case .dismissed: return "Dismissed"
        case .unknown: return ""
        }
    }
}

private struct ThreadConnectCardRow: View {
    let card: ConnectCard

    var body: some View {
        ThreadCardRow(title: "Connect \(card.toolkitName)", detail: card.reason, status: statusText) {
            EmptyView()
        }
    }

    private var statusText: String {
        switch card.status {
        case .pending: return "Waiting for you"
        case .connected: return "Connected"
        case .skipped: return "Skipped"
        case .unknown: return ""
        }
    }
}

private struct ThreadDraftCardRow: View {
    let card: DraftCard

    var body: some View {
        ThreadCardRow(
            title: "Email to \(card.to)",
            detail: card.subject ?? card.text,
            status: statusText
        ) {
            EmptyView()
        }
    }

    private var statusText: String {
        switch card.status {
        case .pending: return "Waiting for approval"
        case .sent: return "Sent"
        case .discarded: return "Discarded"
        case .unknown: return ""
        }
    }
}

private struct ThreadLoginCardRow: View {
    let card: LoginCard

    var body: some View {
        ThreadCardRow(title: "Sign in to \(card.site)", detail: card.reason, status: statusText) {
            EmptyView()
        }
    }

    private var statusText: String {
        switch card.status {
        case .open: return "Waiting for you"
        case .done: return "Signed in"
        case .cancelled: return "Cancelled"
        case .unknown: return ""
        }
    }
}

private struct ThreadCardPlaceholderRow: View {
    let title: String

    var body: some View {
        Text(title)
            .font(.footnote)
            .foregroundStyle(Theme.textTertiary)
    }
}

// MARK: - events and notices

private struct ThreadEventRow: View {
    let event: EventBody

    var body: some View {
        Text(event.text)
            .font(.footnote)
            .foregroundStyle(Theme.textTertiary)
            .frame(maxWidth: .infinity, alignment: .center)
            .accessibilityLabel(event.text)
    }
}

private struct ThreadNoticeRow: View {
    let notice: NoticeBody

    var body: some View {
        HStack(spacing: Spacing.s) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 13))
                .foregroundStyle(toneColor)
            Text(notice.text)
                .font(.footnote)
                .foregroundStyle(toneColor)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityLabel(notice.text)
    }

    private var toneColor: Color {
        switch notice.tone {
        case .some(.warn): return Theme.danger.opacity(0.8)
        case .some(.error): return Theme.danger
        default: return Theme.textTertiary
        }
    }
}

/// Stub rows for the preview; no network.
private enum TaskThreadPreviewStub {
    static func rows() -> [Row] {
        let now = Int(Date().timeIntervalSince1970 * 1000)
        return [
            Row(botId: "b1", generation: 1, seq: 1, updatedSeq: 1, kind: .message, body: .message(MessageBody(role: .user, text: "Please prepare the quarterly report.")), createdAt: now),
            Row(botId: "b1", generation: 1, seq: 2, updatedSeq: 2, kind: .message, body: .message(MessageBody(role: .assistant, text: "I found the numbers in the spreadsheet.", citations: [MessageCitation(url: "https://example.com/q3", title: "Q3 numbers")])), createdAt: now),
            Row(botId: "b1", generation: 1, seq: 3, updatedSeq: 3, kind: .toolCall, body: .toolCall(ToolCallBody(callId: "c1", name: "browser", label: "Reading the spreadsheet", status: .done)), createdAt: now),
            Row(botId: "b1", generation: 1, seq: 4, updatedSeq: 4, kind: .event, body: .event(EventBody(event: "task-changed", text: "Draft ready for review")), createdAt: now),
        ]
    }
}

#Preview {
    VStack {
        TaskThreadView(rows: TaskThreadPreviewStub.rows())
            .padding()
    }
    .background(Theme.background)
}
