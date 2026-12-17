import SwiftUI
import TaskbotKit

/// The approval review screen. The buttons live only in the loaded-and-pending branch; the full
/// `detail` text is always shown before them, in a monospaced card with no truncation, scrolling
/// with the page.
struct ApprovalDetailContainerView: View {
    @Environment(AppSession.self) private var session
    let item: InboxItem

    var body: some View {
        switch session.state {
        case .signedIn(let client):
            if let approvalId = InboxActions.approvalId(item.dedupeKey) {
                ApprovalDetailView(
                    client: client,
                    approvalId: approvalId,
                    onInboxChanged: { await session.inbox.reload() },
                    onUnauthorized: { session.handleUnauthorized() },
                    onDecline: {
                        try await session.inbox.update(item.id, status: .dismissed)
                    }
                )
            } else {
                Text("This request is no longer available")
                    .foregroundStyle(Theme.textSecondary)
            }
        case .signedOut:
            EmptyView()
        }
    }
}

struct ApprovalDetailView: View {
    let client: TaskbotClient
    let approvalId: String
    let onInboxChanged: @MainActor () async -> Void
    let onUnauthorized: @MainActor () -> Void
    let onDecline: @MainActor () async throws -> Void

    @State private var model: ApprovalModel
    @State private var successCount = 0
    @State private var declining = false
    @State private var declineError: String?

    @Environment(\.dismiss) private var dismiss

    init(client: TaskbotClient, approvalId: String, onInboxChanged: @escaping @MainActor () async -> Void, onUnauthorized: @escaping @MainActor () -> Void, onDecline: @escaping @MainActor () async throws -> Void) {
        self.client = client
        self.approvalId = approvalId
        self.onInboxChanged = onInboxChanged
        self.onUnauthorized = onUnauthorized
        self.onDecline = onDecline
        _model = State(initialValue: ApprovalModel(client: client, approvalId: approvalId, onInboxChanged: onInboxChanged, onUnauthorized: onUnauthorized))
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.l) {
                content
            }
            .padding(Spacing.l)
        }
        .background(Theme.background)
        .navigationTitle("Needs you")
        .navigationBarTitleDisplayMode(.inline)
        .sensoryFeedback(.success, trigger: successCount)
        .task {
            await model.load()
        }
    }

    @ViewBuilder
    private var content: some View {
        switch model.state {
        case .loading:
            VStack(spacing: Spacing.m) {
                ProgressView()
                Text("Loading…")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, Spacing.xl)

        case .loaded(let approval):
            VStack(alignment: .leading, spacing: Spacing.m) {
                Text(approval.title)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(Theme.textPrimary)
                Text(approval.tool.replacingOccurrences(of: "_", with: " ").lowercased())
                    .font(.footnote)
                    .foregroundStyle(Theme.textTertiary)

                Card {
                    Text("Details")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.textTertiary)
                    Text(approval.detail)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(Theme.textPrimary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                outcomeOrButtons(approval)
            }

        case .notFound:
            VStack(spacing: Spacing.m) {
                Text("This request is no longer available")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                if let declineError {
                    Text(declineError)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                }
                HStack(spacing: Spacing.m) {
                    SecondaryButton(title: "Retry") {
                        Task { await model.load() }
                    }
                    SecondaryButton(title: "Decline", enabled: !declining, role: .destructive) {
                        decline()
                    }
                }
            }

        case .failed(let message):
            VStack(spacing: Spacing.m) {
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                SecondaryButton(title: "Retry") {
                    Task { await model.load() }
                }
            }
        }
    }

    @ViewBuilder
    private func outcomeOrButtons(_ approval: Approval) -> some View {
        if approval.status == "pending" {
            VStack(alignment: .leading, spacing: Spacing.m) {
                HStack(spacing: Spacing.m) {
                    SecondaryButton(
                        title: "Don't allow",
                        enabled: !model.isDeciding
                    ) {
                        decide(.deny)
                    }
                    PrimaryButton(
                        title: "Allow once",
                        enabled: !model.isDeciding && !approval.paused
                    ) {
                        decide(.allow)
                    }
                }
                if let decisionError = model.decisionError {
                    Text(decisionError)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                }
                if approval.paused {
                    Text("taskbot is paused: resume it under More › Automation")
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                }
            }
        } else {
            Text(outcomeText(approval.status))
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.textSecondary)
        }
    }

    private func decide(_ decision: ApprovalDecision) {
        Task {
            if await model.decide(decision) {
                successCount += 1
            }
        }
    }

    private func decline() {
        declining = true
        declineError = nil
        Task {
            defer { declining = false }
            do {
                try await onDecline()
                dismiss()
            } catch {
                declineError = "Could not decline this request."
            }
        }
    }

    private func outcomeText(_ status: String) -> String {
        switch status {
        case "allowed": return "Allowed once"
        case "always": return "Already answered"
        case "denied": return "Not allowed"
        case "expired": return "Expired"
        default: return "Already answered"
        }
    }
}

#Preview {
    NavigationStack {
        ApprovalDetailContainerView(
            item: InboxItem(
                id: "1", botId: nil, kind: .decision, priority: .urgent,
                title: "Preview decision", body: "Preview body", recommendation: "",
                source: "approval", dedupeKey: "approval:abc", dueAt: nil,
                status: .open, snoozedUntil: nil, area: nil,
                createdAt: Int(Date().timeIntervalSince1970 * 1000),
                updatedAt: Int(Date().timeIntervalSince1970 * 1000)
            )
        )
        .environment(AppSession())
    }
}
