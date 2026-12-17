import Foundation
import Observation
import GrokbotKit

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
    private(set) var decidedSucceeded = false

    private let client: GrokbotClient
    private let approvalId: String
    private let onInboxChanged: @MainActor () async -> Void

    init(client: GrokbotClient, approvalId: String, onInboxChanged: @escaping @MainActor () async -> Void) {
        self.client = client
        self.approvalId = approvalId
        self.onInboxChanged = onInboxChanged
    }

    func load() async {
        state = .loading
        do {
            let approval = try await client.approval(id: approvalId)
            state = .loaded(approval)
        } catch GrokbotError.notFound {
            state = .notFound
        } catch {
            state = .failed("Could not load this approval.")
        }
    }

    /// The buttons only ever appear when the approval is loaded and still pending.
    func decide(_ decision: ApprovalDecision) async {
        guard case .loaded(let approval) = state, approval.status == "pending" else { return }
        isDeciding = true
        defer { isDeciding = false }
        do {
            try await client.decideApproval(id: approvalId, decision: decision)
            decidedSucceeded = true
        } catch {
            // Any error (including .notFound when the approval was answered elsewhere): reload and
            // show its current status. No success line.
        }
        await load()
        await onInboxChanged()
    }
}
