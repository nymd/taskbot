import Foundation
import Observation
import TaskbotKit

/// Where an approval's load ended up.
enum ApprovalLoadState: Equatable {
    case loading
    case loaded(Approval)
    case notFound
    case failed(String)
}

/// Loads one approval and decides it. Mirrors the web's ApprovalInline behaviour.
@MainActor
@Observable
final class ApprovalModel {
    private(set) var state: ApprovalLoadState = .loading
    private(set) var isDeciding = false
    private(set) var decisionError: String?

    private let client: TaskbotClient
    private let approvalId: String
    private let onInboxChanged: @MainActor () async -> Void
    private let onUnauthorized: @MainActor () -> Void

    init(
        client: TaskbotClient,
        approvalId: String,
        onInboxChanged: @escaping @MainActor () async -> Void,
        onUnauthorized: @escaping @MainActor () -> Void
    ) {
        self.client = client
        self.approvalId = approvalId
        self.onInboxChanged = onInboxChanged
        self.onUnauthorized = onUnauthorized
    }

    func load() async {
        state = .loading
        do {
            let approval = try await client.approval(id: approvalId)
            state = .loaded(approval)
        } catch TaskbotError.notFound {
            state = .notFound
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                onUnauthorized()
                return
            }
            state = .failed("Could not load this approval.")
        } catch {
            state = .failed("Could not load this approval.")
        }
    }

    /// The buttons only ever appear when the approval is loaded and still pending. Returns true
    /// when the decision succeeded, so the view can fire haptic feedback on success only. A
    /// paused taskbot still accepts a denial; the view disables the allow button while paused.
    func decide(_ decision: ApprovalDecision) async -> Bool {
        guard !isDeciding, case .loaded(let approval) = state, approval.status == "pending", (!approval.paused || decision.rawValue == "deny") else { return false }
        isDeciding = true
        decisionError = nil
        defer { isDeciding = false }
        var succeeded = false
        do {
            try await client.decideApproval(id: approvalId, decision: decision)
            succeeded = true
        } catch {
            if let error = error as? TaskbotError, case .unauthorized = error {
                onUnauthorized()
            }
            // Any error (including .notFound when the approval was answered elsewhere): reload and
            // show its current status. Show an inline error so a failed decision is not silent.
            decisionError = "Could not record that answer."
        }
        await load()
        await onInboxChanged()
        return succeeded
    }
}
