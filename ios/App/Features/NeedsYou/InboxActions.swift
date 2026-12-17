import Foundation
import TaskbotKit

/// The server's exact body for an approval too large to display here.
let tooLargeApprovalBody = "Waiting for your answer. This request is too large to show here: open the chat to answer it."

/// The Needs you view model for one item: thin over `InboxStore`.
enum InboxActions {
    /// The approval id carried in `dedupeKey`, or nil for non-approval items.
    static func approvalId(_ dedupeKey: String) -> String? {
        guard dedupeKey.hasPrefix("approval:") else { return nil }
        let id = String(dedupeKey.dropFirst("approval:".count))
        return id.isEmpty ? nil : id
    }

    static func isApproval(source: String) -> Bool {
        source == "approval"
    }

    static func isUnreviewable(source: String, body: String) -> Bool {
        isApproval(source: source) && body == tooLargeApprovalBody
    }

    /// Local snooze targets, mirroring the web: 1 hour, tomorrow 9:00, 1 week.
    static func snoozeTargets(now: Date = Date()) -> [(label: String, at: Int)] {
        let calendar = Calendar.current
        let hour = now.addingTimeInterval(3600)
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: now) ?? now
        let tomorrowNine = calendar.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow) ?? tomorrow
        let week = now.addingTimeInterval(7 * 86400)
        func ms(_ date: Date) -> Int { Int(date.timeIntervalSince1970 * 1000) }
        return [
            ("1 hour", ms(hour)),
            ("Tomorrow 9:00", ms(tomorrowNine)),
            ("1 week", ms(week)),
        ]
    }

    /// Kind label like the web's KIND_LABEL table.
    static func kindLabel(_ kind: TaskbotKit.InboxKind) -> String {
        switch kind {
        case .decision: return "Decision"
        case .finding: return "Finding"
        case .problem: return "Problem"
        case .commitment: return "Commitment"
        case .opportunity: return "Opportunity"
        case .followup: return "Follow-up"
        case .unknown: return "Item"
        }
    }
}

extension InboxItem: Identifiable {}
