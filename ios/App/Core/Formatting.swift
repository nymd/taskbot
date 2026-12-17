import Foundation

/// Date formatting shared by the Needs you views: unix-milliseconds to human strings.
enum Formatting {
    private nonisolated(unsafe) static let relativeFormatter: RelativeDateTimeFormatter = {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .short
        return formatter
    }()

    private nonisolated(unsafe) static let dateFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .medium
        formatter.timeStyle = .none
        return formatter
    }()

    /// "3h", "22h", "2d"-style short relative time from unix milliseconds.
    static func relativeShort(_ milliseconds: Int) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(milliseconds) / 1000)
        return relativeFormatter.localizedString(for: date, relativeTo: Date())
    }

    /// A short date like "Dec 16".
    static func shortDate(_ milliseconds: Int) -> String {
        dateFormatter.string(from: Date(timeIntervalSince1970: TimeInterval(milliseconds) / 1000))
    }

    /// The due-date label with a clock time when the due date is today, like the web inbox.
    static func dueLabel(_ milliseconds: Int) -> String {
        let due = Date(timeIntervalSince1970: TimeInterval(milliseconds) / 1000)
        if Calendar.current.isDateInToday(due) {
            let time = DateFormatter()
            time.timeStyle = .short
            time.dateStyle = .none
            return "Due \(shortDate(milliseconds)) \(time.string(from: due))"
        }
        return "Due \(shortDate(milliseconds))"
    }
}
