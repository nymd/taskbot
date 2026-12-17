import AppIntents
import TaskbotKit

/// Reads the open inbox and speaks what needs you. Changes nothing.
struct WhatNeedsMeIntent: AppIntent, ProvidesDialog {
    static let title: LocalizedStringResource = "What needs me"
    static let openAppWhenRun = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    private var spoken = "I couldn't reach Taskbot."

    var dialog: Dialog { IntentDialog(stringLiteral: spoken) }

    func perform() async throws -> some IntentResult & ProvidesDialog {
        guard let client = SessionKeychain.client() else {
            spoken = Self.notPairedMessage
            return IntentDialog(stringLiteral: spoken)
        }
        let items: [InboxItem]
        do {
            items = try await client.inbox()
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                spoken = Self.notPairedMessage
            } else {
                spoken = "I couldn't reach Taskbot."
            }
            return IntentDialog(stringLiteral: spoken)
        } catch {
            spoken = "I couldn't reach Taskbot."
            return IntentDialog(stringLiteral: spoken)
        }
        let summary = NeedsSummary(items: items)
        if summary.count == 0 {
            spoken = "Nothing needs you."
        } else if summary.count == 1 {
            spoken = "1 thing needs you."
            if let top = summary.topTitle {
                spoken += " The first is \(top)."
            }
        } else {
            spoken = "\(summary.count) things need you."
            if let top = summary.topTitle {
                spoken += " The first is \(top)."
            }
        }
        return IntentDialog(stringLiteral: spoken)
    }

    static let notPairedMessage = "Open Taskbot and pair it first."
}

/// Creates a task, at most. Never starts, approves, sends or deletes anything.
struct AddTaskIntent: AppIntent, ProvidesDialog {
    static let title: LocalizedStringResource = "Add a task"
    static let openAppWhenRun = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @Parameter(title: "Task", requestValueDialog: "What's the task?")
    var title: String

    private var spoken = "I couldn't reach Taskbot."

    var dialog: Dialog { IntentDialog(stringLiteral: spoken) }

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let text = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            throw $title.needsValueError("What's the task?")
        }
        guard text.utf16.count <= 200 else {
            spoken = "That task is too long."
            return IntentDialog(stringLiteral: spoken)
        }
        guard let client = SessionKeychain.client() else {
            spoken = "Open Taskbot and pair it first."
            return IntentDialog(stringLiteral: spoken)
        }
        do {
            _ = try await client.createTask(title: text)
        } catch let error as TaskbotError {
            if case .unauthorized = error {
                spoken = "Open Taskbot and pair it first."
            } else {
                spoken = "I couldn't reach Taskbot."
            }
            return IntentDialog(stringLiteral: spoken)
        } catch {
            spoken = "I couldn't reach Taskbot."
            return IntentDialog(stringLiteral: spoken)
        }
        spoken = "Added \(text)."
        return IntentDialog(stringLiteral: spoken)
    }
}

/// The Siri Shortcuts the app offers. Every phrase names the app.
struct TaskbotShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        [
            AppShortcut(
                intent: WhatNeedsMeIntent(),
                phrases: [
                    "What needs me in \(.applicationName)",
                    "Check \(.applicationName)",
                ],
                shortTitle: "What needs me",
                systemImageName: "bell.badge"
            ),
            AppShortcut(
                intent: AddTaskIntent(),
                phrases: [
                    "Add a task in \(.applicationName)",
                    "New \(.applicationName) task",
                ],
                shortTitle: "Add a task",
                systemImageName: "plus.circle"
            ),
        ]
    }
}