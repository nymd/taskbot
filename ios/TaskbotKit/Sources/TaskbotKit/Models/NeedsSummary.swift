import Foundation

/// The Needs you summary shared by the app and the widget: the badge count and the title to show.
public struct NeedsSummary: Sendable, Equatable {
    /// Open items with urgent or normal priority, the Needs you badge count.
    public let count: Int

    /// Title of the first urgent item, then of the first normal item; newest `createdAt` first.
    public let topTitle: String?

    public init(items: [InboxItem]) {
        let needs = items.filter { $0.priority == .urgent || $0.priority == .normal }
        count = needs.count
        let sorted = needs.sorted { lhs, rhs in
            let rank = { (p: InboxPriority) -> Int in p == .urgent ? 0 : 1 }
            if rank(lhs.priority) != rank(rhs.priority) { return rank(lhs.priority) < rank(rhs.priority) }
            return lhs.createdAt > rhs.createdAt
        }
        topTitle = sorted.first?.title
    }
}