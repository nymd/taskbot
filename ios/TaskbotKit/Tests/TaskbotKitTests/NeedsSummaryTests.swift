import Testing
@testable import TaskbotKit

private func item(title: String, priority: InboxPriority, createdAt: Int) -> InboxItem {
    InboxItem(
        id: title,
        botId: nil,
        kind: .unknown,
        priority: priority,
        title: title,
        body: "",
        recommendation: "",
        source: "",
        dedupeKey: title,
        dueAt: nil,
        status: .open,
        snoozedUntil: nil,
        area: nil,
        createdAt: createdAt,
        updatedAt: createdAt
    )
}

@Suite
struct NeedsSummaryTests {
    @Test
    func empty() {
        let summary = NeedsSummary(items: [])
        #expect(summary.count == 0)
        #expect(summary.topTitle == nil)
    }

    @Test
    func onlyLowPriority() {
        let summary = NeedsSummary(items: [
            item(title: "A", priority: .low, createdAt: 1),
            item(title: "B", priority: .unknown, createdAt: 2),
        ])
        #expect(summary.count == 0)
        #expect(summary.topTitle == nil)
    }

    @Test
    func urgentBeatsNewerNormal() {
        let summary = NeedsSummary(items: [
            item(title: "Urgent", priority: .urgent, createdAt: 10),
            item(title: "Newer normal", priority: .normal, createdAt: 20),
        ])
        #expect(summary.count == 2)
        #expect(summary.topTitle == "Urgent")
    }

    @Test
    func newestAmongEquals() {
        let summary = NeedsSummary(items: [
            item(title: "Old", priority: .normal, createdAt: 1),
            item(title: "Newest", priority: .normal, createdAt: 3),
            item(title: "Middle", priority: .normal, createdAt: 2),
        ])
        #expect(summary.count == 3)
        #expect(summary.topTitle == "Newest")
    }
}