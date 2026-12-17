import Foundation
import Observation
import TaskbotKit

/// The values a send was confirmed against, captured when Send was tapped.
struct DraftSendSnapshot: Equatable, Sendable {
    let draftId: String
    let rev: Int
    let attempt: Int
    let accountId: String?
    let checkedSent: Bool
    let to: [String]
    let cc: [String]
    let bcc: [String]
}

/// Makes invisible format characters visible, so a draft can't hide text with control codes.
func draftSafeText(_ text: String) -> String {
    var result = ""
    result.reserveCapacity(text.count)
    for scalar in text.unicodeScalars {
        if scalar.properties.generalCategory == .format {
            result += "\\u{\(String(scalar.value, radix: 16).uppercased())}"
        } else {
            result.unicodeScalars.append(scalar)
        }
    }
    return result
}

/// Splits on commas that are outside double quotes, so `"Smith, Michelle" <m@x.io>` stays one recipient.
/// Curly quotes count as double quotes, because iOS autocorrect turns them in while typing.
func splitDraftRecipients(_ text: String) -> [String] {
    var result: [String] = []
    var current = ""
    var quoted = false
    for character in text {
        if character == "\"" || character == "\u{201C}" || character == "\u{201D}" {
            quoted.toggle()
            current.append("\"")
        } else if character == ",", !quoted {
            result.append(current)
            current = ""
        } else {
            current.append(character)
        }
    }
    result.append(current)
    return result
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
}

/// A draft card's state: the typed fields, the review gate and the actions on the draft.
@MainActor
@Observable
final class DraftModel {
    var to = ""
    var cc = ""
    var bcc = ""
    var subject = ""
    var body = ""
    var isEditing = false
    var isBusy = false
    var error: String?

    /// Bumped by the detail model after every drafts reload; the review gate watches it.
    private(set) var reloadCount = 0

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?
    private var currentDraft: TaskDraft?
    private var conflictPending = false
    private var conflictedReloadCount: Int?
    private var editBaseRev: Int?
    private var reviewedRev: Int?
    private var reviewedAttempt: Int?
    private var reviewedAccountId: String?
    private let onAdopt: (TaskDraft) -> Void
    private let onChanged: () async -> Void

    /// True once a send of this card has succeeded.
    private(set) var hasSent = false

    /// True when a 409 or a rev, attempt or accountId that changed since the last review blocks Send.
    var needsReview: Bool {
        conflictPending
            || (reviewedRev != nil && (currentDraft?.rev != reviewedRev
                || currentDraft?.attempt != reviewedAttempt
                || currentDraft?.accountId != reviewedAccountId))
    }

    /// "Review changes" unlocks once a reload has landed after the conflict.
    var canReview: Bool {
        if let conflicted = conflictedReloadCount {
            return reloadCount > conflicted
        }
        return true
    }

    init(draft: TaskDraft, onAdopt: @escaping (TaskDraft) -> Void, onChanged: @escaping () async -> Void) {
        self.onAdopt = onAdopt
        self.onChanged = onChanged
        noteDraft(draft)
    }

    func setClient(_ client: TaskbotClient?) {
        self.client = client
    }

    /// A refetched draft replaces the typed fields only while not editing, so typing is never overwritten.
    func noteDraft(_ draft: TaskDraft) {
        currentDraft = draft
        if draft.status == .sent {
            hasSent = true
        }
        if !isEditing {
            syncFields(draft)
        }
    }

    func noteReload(_ count: Int) {
        reloadCount = count
    }

    private func syncFields(_ draft: TaskDraft) {
        to = draft.to.joined(separator: ", ")
        cc = draft.cc.joined(separator: ", ")
        bcc = draft.bcc.joined(separator: ", ")
        subject = draft.subject
        body = draft.body
    }

    // MARK: - editing

    func beginEditing(draft: TaskDraft) {
        editBaseRev = draft.rev
        syncFields(draft)
        error = nil
        isEditing = true
    }

    func cancelEditing(draft: TaskDraft) {
        syncFields(draft)
        error = nil
        isEditing = false
    }

    /// The only place the review gate clears: the user has looked at the current draft.
    func reviewChanges(draft: TaskDraft) {
        syncFields(draft)
        editBaseRev = draft.rev
        conflictedReloadCount = nil
        conflictPending = false
        reviewedRev = draft.rev
        reviewedAttempt = draft.attempt
        reviewedAccountId = draft.accountId
        error = nil
    }

    /// Save always sends the rev the form was opened against, so a newer agent draft is never
    /// silently overwritten with older typed text. The account is left to the server.
    func save() async {
        guard let draft = currentDraft, let client else { return }
        isBusy = true
        error = nil
        defer { isBusy = false }
        do {
            let updated = try await client.updateDraft(
                id: draft.id,
                rev: editBaseRev ?? draft.rev,
                to: splitDraftRecipients(to),
                cc: splitDraftRecipients(cc),
                bcc: splitDraftRecipients(bcc),
                subject: subject,
                body: body
            )
            onAdopt(updated)
            reviewedRev = updated.rev
            reviewedAttempt = updated.attempt
            reviewedAccountId = updated.accountId
            isEditing = false
            await onChanged()
        } catch is CancellationError {
        } catch let failure as TaskbotError {
            if case .conflict = failure {
                conflictedReloadCount = reloadCount
                conflictPending = true
                await onChanged()
                error = "The draft changed while you were editing. Review the changes."
            } else {
                self.error = TasksModel.errorMessage(from: failure, fallback: "Could not save the draft.")
                handleUnauthorizedIfNeeded(failure)
            }
        } catch {
            self.error = "Could not save the draft."
        }
    }

    // MARK: - sending

    func makeSendSnapshot(draft: TaskDraft, checkedSent: Bool) -> DraftSendSnapshot {
        DraftSendSnapshot(
            draftId: draft.id,
            rev: draft.rev,
            attempt: draft.attempt,
            accountId: draft.accountId,
            checkedSent: checkedSent,
            to: draft.to,
            cc: draft.cc,
            bcc: draft.bcc
        )
    }

    /// The only send call site: it compares the draft the user confirmed against the one on
    /// screen, and never retries a conflict — it reloads and asks for a review instead.
    func confirmSend(snapshot: DraftSendSnapshot) async {
        guard let current = currentDraft, let client else { return }
        if current.rev != snapshot.rev
            || current.attempt != snapshot.attempt
            || current.accountId != snapshot.accountId {
            conflictPending = true
            error = "This draft changed. Review it before sending."
            return
        }
        guard !isBusy else { return }
        isBusy = true
        error = nil
        defer { isBusy = false }
        do {
            let updated = try await client.sendDraft(
                id: snapshot.draftId,
                rev: snapshot.rev,
                attempt: snapshot.attempt,
                accountId: snapshot.accountId,
                checkedSent: snapshot.checkedSent
            )
            hasSent = updated.status == .sent
            onAdopt(updated)
            await onChanged()
        } catch is CancellationError {
            await onChanged()
        } catch let failure as TaskbotError {
            if case .conflict = failure {
                conflictedReloadCount = reloadCount
                conflictPending = true
                await onChanged()
                error = "This draft changed. Review it before sending."
            } else {
                await onChanged()
                self.error = TasksModel.errorMessage(from: failure, fallback: "Could not send the draft.")
                handleUnauthorizedIfNeeded(failure)
            }
        } catch {
            await onChanged()
            self.error = "Could not send the draft."
        }
    }

    // MARK: - discard

    /// Discards the draft at the rev the button was tapped against; a 409 reloads instead.
    func discard(rev: Int) async {
        guard let draft = currentDraft, let client else { return }
        isBusy = true
        error = nil
        defer { isBusy = false }
        do {
            let updated = try await client.discardDraft(id: draft.id, rev: rev)
            onAdopt(updated)
            await onChanged()
        } catch is CancellationError {
        } catch let failure as TaskbotError {
            if case .conflict = failure {
                conflictedReloadCount = reloadCount
                conflictPending = true
                await onChanged()
                error = "This draft changed. Review it before discarding."
            } else {
                self.error = TasksModel.errorMessage(from: failure, fallback: "Could not discard the draft.")
                handleUnauthorizedIfNeeded(failure)
            }
        } catch {
            self.error = "Could not discard the draft."
        }
    }

    private func handleUnauthorizedIfNeeded(_ failure: Error) {
        if case TaskbotError.unauthorized = failure {
            onUnauthorized?()
        }
    }
}
