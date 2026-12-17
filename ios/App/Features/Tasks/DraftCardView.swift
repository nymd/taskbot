import SwiftUI
import TaskbotKit

/// One email draft: recipients, subject, body and the send/edit/discard actions.
struct DraftCardView: View {
    @Environment(AppSession.self) private var session

    let draft: TaskDraft
    let reloadCount: Int
    let onAdopt: (TaskDraft) -> Void
    let onChanged: () async -> Void

    @State private var model: DraftModel
    @State private var showDiscardConfirm = false
    @State private var discardRev = 0
    @State private var sendSnapshot: DraftSendSnapshot?
    @State private var showSendConfirm = false
    @State private var sendTapCount = 0

    init(
        draft: TaskDraft,
        reloadCount: Int,
        onAdopt: @escaping (TaskDraft) -> Void,
        onChanged: @escaping () async -> Void
    ) {
        self.draft = draft
        self.reloadCount = reloadCount
        self.onAdopt = onAdopt
        self.onChanged = onChanged
        _model = State(initialValue: DraftModel(draft: draft, onAdopt: onAdopt, onChanged: onChanged))
    }

    private var currentClient: TaskbotClient? {
        if case .signedIn(let client) = session.state { return client }
        return nil
    }

    var body: some View {
        cardBody
            .onAppear {
                model.setClient(currentClient)
                model.onUnauthorized = { session.handleUnauthorized() }
            }
            .onChange(of: draft) { _, newDraft in
                model.noteDraft(newDraft)
            }
            .onChange(of: reloadCount) { _, count in
                model.noteReload(count)
            }
            .confirmationDialog(
                "Discard this draft?",
                isPresented: $showDiscardConfirm,
                titleVisibility: .visible
            ) {
                Button("Discard", role: .destructive) {
                    let rev = discardRev
                    Task { await model.discard(rev: rev) }
                }
                Button("Cancel", role: .cancel) { }
            } message: {
                Text(draftSafeText(draft.subject.isEmpty ? "(no subject)" : draft.subject))
            }
            .confirmationDialog(
                "Send this email?",
                isPresented: $showSendConfirm,
                titleVisibility: .visible
            ) {
                Button("Send") {
                    sendTapCount += 1
                    if let snapshot = sendSnapshot {
                        Task { await model.confirmSend(snapshot: snapshot) }
                    }
                    sendSnapshot = nil
                }
                Button("Cancel", role: .cancel) {
                    sendSnapshot = nil
                }
            } message: {
                if let snapshot = sendSnapshot {
                    Text(sendConfirmMessage(snapshot))
                }
            }
            .sensoryFeedback(.impact, trigger: sendTapCount)
            .sensoryFeedback(.success, trigger: model.hasSent)
    }

    private func sendConfirmMessage(_ snapshot: DraftSendSnapshot) -> String {
        var lines: [String] = []
        if snapshot.checkedSent {
            lines.append("This may send the email twice.")
        }
        if snapshot.to.isEmpty && snapshot.cc.isEmpty && snapshot.bcc.isEmpty {
            lines.append("No recipients.")
        } else {
            if !snapshot.to.isEmpty {
                lines.append("To: \(snapshot.to.map { draftSafeText($0) }.joined(separator: ", "))")
            }
            if !snapshot.cc.isEmpty {
                lines.append("Cc: \(snapshot.cc.map { draftSafeText($0) }.joined(separator: ", "))")
            }
            if !snapshot.bcc.isEmpty {
                lines.append("Bcc: \(snapshot.bcc.map { draftSafeText($0) }.joined(separator: ", "))")
            }
        }
        return lines.joined(separator: "\n")
    }

    // MARK: - card

    @ViewBuilder
    private var cardBody: some View {
        if draft.status == .sending {
            Card {
                HStack(spacing: Spacing.m) {
                    ProgressView()
                    Text("Sending…")
                        .font(.subheadline)
                        .foregroundStyle(Theme.textSecondary)
                }
            }
            .accessibilityLabel("Sending email draft")
        } else {
            Card {
                VStack(alignment: .leading, spacing: Spacing.s) {
                    topRow
                    if draft.threadId != nil {
                        Text("Reply in thread")
                            .font(.caption)
                            .foregroundStyle(Theme.textTertiary)
                    }
                    if model.isEditing {
                        editForm
                    } else {
                        displayForm
                    }
                    if let error = model.error {
                        Text(draftSafeText(error))
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                            .accessibilityLabel(draftSafeText(error))
                    }
                    actionRow
                }
            }
        }
    }

    private var topRow: some View {
        HStack(spacing: Spacing.s) {
            Image(systemName: "envelope")
                .font(.footnote)
                .foregroundStyle(Theme.textSecondary)
                .accessibilityHidden(true)
            Text("Email")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.textPrimary)
            Spacer()
            if canDiscard {
                Button {
                    discardRev = draft.rev
                    showDiscardConfirm = true
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Theme.textTertiary)
                        .padding(Spacing.s)
                }
                .buttonStyle(.plain)
                .disabled(model.isBusy)
                .accessibilityLabel("Discard draft")
            }
        }
    }

    /// Discard exists only for the states the server accepts it in: draft, failed and unknown.
    private var canDiscard: Bool {
        !model.isEditing
            && (draft.status == .draft || draft.status == .failed || draft.status == .unknownDelivery)
    }

    // MARK: - display

    private var displayForm: some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            displayRow("To", draft.to.joined(separator: "\n"))
            if !draft.cc.isEmpty {
                displayRow("Cc", draft.cc.joined(separator: "\n"))
            }
            if !draft.bcc.isEmpty {
                displayRow("Bcc", draft.bcc.joined(separator: "\n"))
            }
            displayRow("From", draft.from ?? "No account selected", isPlaceholder: draft.from == nil)
            displayRow("Subject", draft.subject.isEmpty ? "(no subject)" : draft.subject)

            Text(draftSafeText(draft.body))
                .font(.body)
                .foregroundStyle(Theme.textPrimary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, Spacing.xs)

            if draft.status == .unknownDelivery {
                Text("We couldn't confirm whether this was sent. Check your Sent folder first.")
                    .font(.footnote)
                    .foregroundStyle(Theme.textTertiary)
            }
            if (draft.status == .failed || draft.status == .unknownDelivery),
               let error = draft.error, !error.isEmpty {
                Text(draftSafeText(error))
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
            }
        }
    }

    private func displayRow(_ label: String, _ value: String, isPlaceholder: Bool = false) -> some View {
        HStack(alignment: .top, spacing: Spacing.m) {
            Text(label)
                .font(.footnote)
                .foregroundStyle(Theme.textTertiary)
                .frame(width: 60, alignment: .leading)
            Text(draftSafeText(value))
                .font(.footnote)
                .foregroundStyle(isPlaceholder ? Theme.danger : Theme.textPrimary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: - editing

    private var editForm: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            editField("To", text: $model.to)
            editField("Cc", text: $model.cc)
            editField("Bcc", text: $model.bcc)
            if draft.threadId != nil {
                editField("Subject", text: $model.subject, isDisabled: true)
            } else {
                editField("Subject", text: $model.subject)
            }
            VStack(alignment: .leading, spacing: Spacing.xs) {
                Text("Body")
                    .font(.footnote)
                    .foregroundStyle(Theme.textTertiary)
                TextEditor(text: $model.body)
                    .font(.footnote)
                    .scrollContentBackground(.hidden)
                    .frame(minHeight: 160)
                    .padding(Spacing.xs)
                    .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))
            }
        }
        .disabled(model.isBusy)
    }

    private func editField(_ label: String, text: Binding<String>, isDisabled: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            Text(label)
                .font(.footnote)
                .foregroundStyle(Theme.textTertiary)
            TextField(label, text: text)
                .textFieldStyle(.plain)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .padding(Spacing.s)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))
                .disabled(isDisabled)
        }
    }

    // MARK: - actions

    @ViewBuilder
    private var actionRow: some View {
        if model.isEditing {
            HStack(spacing: Spacing.s) {
                Button {
                    model.cancelEditing(draft: draft)
                } label: {
                    Text("Cancel")
                        .font(.subheadline)
                        .foregroundStyle(Theme.textSecondary)
                        .padding(.horizontal, Spacing.m)
                        .padding(.vertical, Spacing.xs)
                        .overlay(Capsule().stroke(Theme.border, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(model.isBusy)
                .accessibilityLabel("Cancel editing")
                Spacer()
                if model.needsReview {
                    Button {
                        model.reviewChanges(draft: draft)
                    } label: {
                        Text("Review changes")
                            .font(.subheadline)
                            .foregroundStyle(Theme.link)
                            .padding(.horizontal, Spacing.m)
                            .padding(.vertical, Spacing.xs)
                            .overlay(Capsule().stroke(Theme.border, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(!model.canReview || model.isBusy)
                    .accessibilityLabel("Review the changes")
                }
                Button {
                    Task { await model.save() }
                } label: {
                    Text("Save")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.link)
                        .padding(.horizontal, Spacing.m)
                        .padding(.vertical, Spacing.xs)
                        .background(Theme.link.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(model.isBusy || model.needsReview)
                .accessibilityLabel("Save draft")
            }
        } else if draft.status == .sent {
            Text("Sent")
                .font(.footnote.weight(.medium))
                .foregroundStyle(Theme.ready)
        } else if draft.status == .other {
            EmptyView()
        } else {
            HStack(spacing: Spacing.s) {
                if draft.status == .draft || draft.status == .failed {
                    Button {
                        model.beginEditing(draft: draft)
                    } label: {
                        Text("Edit")
                            .font(.subheadline)
                            .foregroundStyle(Theme.textSecondary)
                            .padding(.horizontal, Spacing.m)
                            .padding(.vertical, Spacing.xs)
                            .overlay(Capsule().stroke(Theme.border, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(model.isBusy)
                    .accessibilityLabel("Edit draft")
                }
                if model.needsReview {
                    Button {
                        model.reviewChanges(draft: draft)
                    } label: {
                        Text("Review changes")
                            .font(.subheadline)
                            .foregroundStyle(Theme.link)
                            .padding(.horizontal, Spacing.m)
                            .padding(.vertical, Spacing.xs)
                            .overlay(Capsule().stroke(Theme.border, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(!model.canReview || model.isBusy)
                    .accessibilityLabel("Review the changes")
                }
                Spacer()
                if draft.status == .unknownDelivery {
                    Button {
                        confirmSendTap(checkedSent: true)
                    } label: {
                        Text("I checked, send it")
                            .font(.subheadline)
                            .foregroundStyle(Theme.textSecondary)
                            .padding(.horizontal, Spacing.m)
                            .padding(.vertical, Spacing.xs)
                            .overlay(Capsule().stroke(Theme.border, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(model.isBusy || model.needsReview || draft.from == nil)
                    .accessibilityLabel("I checked my Sent folder, send it")
                } else {
                    Button {
                        confirmSendTap(checkedSent: false)
                    } label: {
                        Text("Send")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Theme.link)
                            .padding(.horizontal, Spacing.m)
                            .padding(.vertical, Spacing.xs)
                            .background(Theme.link.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(model.isBusy || draft.from == nil || model.needsReview)
                    .accessibilityLabel("Send draft")
                }
            }
        }
    }

    private func confirmSendTap(checkedSent: Bool) {
        sendSnapshot = model.makeSendSnapshot(draft: draft, checkedSent: checkedSent)
        showSendConfirm = true
    }
}

/// Stub draft for the preview; no network.
private enum DraftCardPreviewStub {
    static func draft() -> TaskDraft {
        TaskDraft(
            id: "d1", taskId: "t1", account: "me@example.com", accountId: "a1",
            from: "me@example.com", to: ["friend@example.com"], cc: [], bcc: [],
            subject: "Quarterly report", body: "Hi,\n\nHere is the quarterly report.",
            threadId: nil, rev: 3, attempt: 0, status: .draft, error: nil,
            updatedAt: Int(Date().timeIntervalSince1970 * 1000)
        )
    }
}

#Preview {
    DraftCardView(
        draft: DraftCardPreviewStub.draft(),
        reloadCount: 0,
        onAdopt: { _ in },
        onChanged: { }
    )
    .padding()
    .background(Theme.background)
    .environment(AppSession())
}
