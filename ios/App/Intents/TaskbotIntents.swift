import AppIntents
import TaskbotKit

private struct RequestTimeoutError: Error {}

/// Runs `operation`, giving up after `seconds` by racing it against a sleep; the loser is cancelled.
private func withTaskbotTimeout<T: Sendable>(
    seconds: UInt64,
    _ operation: @Sendable @escaping () async throws -> T
) async throws -> T {
    try await withThrowingTaskGroup(of: T.self) { group in
        group.addTask { try await operation() }
        group.addTask {
            try await Task.sleep(nanoseconds: seconds * 1_000_000_000)
            throw RequestTimeoutError()
        }
        let value = try await group.next()!
        group.cancelAll()
        return value
    }
}

/// Reads the open inbox and speaks what needs you. Changes nothing.
struct WhatNeedsMeIntent: AppIntent {
    static let title: LocalizedStringResource = "What needs me"
    static let openAppWhenRun = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    func perform() async throws -> some IntentResult & ProvidesDialog {
        var text: String
        guard let client = SessionKeychain.client() else {
            text = Self.notPairedMessage
            return .result(dialog: IntentDialog(stringLiteral: text))
        }
        let items: [InboxItem]
        do {
            items = try await withTaskbotTimeout(seconds: 8) { try await client.inbox() }
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                text = Self.notPairedMessage
            } else {
                text = "I couldn't reach Taskbot."
            }
            return .result(dialog: IntentDialog(stringLiteral: text))
        } catch {
            text = "I couldn't reach Taskbot."
            return .result(dialog: IntentDialog(stringLiteral: text))
        }
        let summary = NeedsSummary(items: items)
        if summary.count == 0 {
            text = "Nothing needs you."
        } else if summary.count == 1 {
            text = "1 thing needs you."
            if let top = summary.topTitle {
                text += " The first is \(top)."
            }
        } else {
            text = "\(summary.count) things need you."
            if let top = summary.topTitle {
                text += " The first is \(top)."
            }
        }
        return .result(dialog: IntentDialog(stringLiteral: text))
    }

    static let notPairedMessage = "Open Taskbot and pair it first."
}

/// Creates a task, at most. Never starts, approves, sends or deletes anything.
struct AddTaskIntent: AppIntent {
    static let title: LocalizedStringResource = "Add a task"
    static let openAppWhenRun = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @Parameter(title: "Task", requestValueDialog: "What's the task?")
    var title: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let text = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            throw $title.needsValueError("What's the task?")
        }
        guard text.utf16.count <= 200 else {
            return .result(dialog: IntentDialog(stringLiteral: "That task is too long."))
        }
        guard let client = SessionKeychain.client() else {
            return .result(dialog: IntentDialog(stringLiteral: Self.notPairedMessage))
        }
        do {
            _ = try await withTaskbotTimeout(seconds: 8) { try await client.createTask(title: text) }
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                return .result(dialog: IntentDialog(stringLiteral: Self.notPairedMessage))
            }
            return .result(dialog: IntentDialog(stringLiteral: "I couldn't reach Taskbot."))
        } catch {
            return .result(dialog: IntentDialog(stringLiteral: "I couldn't reach Taskbot."))
        }
        return .result(dialog: IntentDialog(stringLiteral: "Added \(text)."))
    }

    static let notPairedMessage = "Open Taskbot and pair it first."
}

/// The Siri Shortcuts the app offers. Every phrase names the app.
struct TaskbotShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: WhatNeedsMeIntent(),
            phrases: [
                "What needs me in \(.applicationName)",
                "Check \(.applicationName)",
            ],
            shortTitle: "What needs me",
            systemImageName: "bell.badge"
        )
        AppShortcut(
            intent: AddTaskIntent(),
            phrases: [
                "Add a task in \(.applicationName)",
                "New \(.applicationName) task",
            ],
            shortTitle: "Add a task",
            systemImageName: "plus.circle"
        )
    }
}