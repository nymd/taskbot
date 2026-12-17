import SwiftUI
import TaskbotKit

/// Amber for "waiting on you": the shell has no amber, so a private constant in the same family.
private let taskNeedsAmber = Color(uiColor: UIColor { trait in
    trait.userInterfaceStyle == .dark
        ? UIColor(red: 0xF0 / 255, green: 0xA7 / 255, blue: 0x3C / 255, alpha: 1)
        : UIColor(red: 0xD9 / 255, green: 0x77 / 255, blue: 0x06 / 255, alpha: 1)
})

/// One row of the task list: status glyph, title, age and the status/summary line.
struct TaskRow: View {
    let task: TaskItem
    let onStart: (TaskItem) -> Void

    @State private var startTapCount = 0
    @State private var isStarting = false

    var body: some View {
        HStack(spacing: Spacing.m) {
            statusGlyph
                .frame(width: 22, height: 22)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: Spacing.s) {
                    Text(task.title)
                        .font(.body)
                        .foregroundStyle(Theme.textPrimary)
                        .lineLimit(1)
                    Spacer(minLength: Spacing.s)
                    if task.state != .todo {
                        Text(Formatting.relativeShort(task.updatedAt))
                            .font(.caption)
                            .foregroundStyle(Theme.textTertiary)
                    }
                }
                subLine
            }

            if task.state == .todo {
                Button {
                    guard !isStarting else { return }
                    isStarting = true
                    startTapCount += 1
                    onStart(task)
                } label: {
                    Text("Start")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.link)
                        .padding(.horizontal, Spacing.m)
                        .padding(.vertical, Spacing.xs)
                        .background(Theme.link.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isStarting)
                .accessibilityLabel("Start \(task.title)")
            }
        }
        .padding(.vertical, Spacing.s)
        .areaStripe(task.area)
        .sensoryFeedback(.impact, trigger: startTapCount)
    }

    // MARK: - status glyph

    @ViewBuilder
    private var statusGlyph: some View {
        switch task.state {
        case .ready:
            Image(systemName: "circle")
                .font(.system(size: 16))
                .foregroundStyle(Theme.ready)
        case .working:
            ProgressView()
                .controlSize(.small)
                .tint(Theme.link)
        case .needsInput:
            Image(systemName: "circle")
                .font(.system(size: 16))
                .foregroundStyle(taskNeedsAmber)
        case .todo:
            sourceGlyph
        case .done:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 16))
                .foregroundStyle(Theme.textSecondary)
        case .unknown:
            Image(systemName: "circle")
                .font(.system(size: 16))
                .foregroundStyle(Theme.textTertiary)
        }
    }

    @ViewBuilder
    private var sourceGlyph: some View {
        switch task.source {
        case .some(.gmail):
            Image(systemName: "envelope")
                .font(.system(size: 15))
                .foregroundStyle(Theme.textSecondary)
        case .some(.gdrive):
            Image(systemName: "folder")
                .font(.system(size: 15))
                .foregroundStyle(Theme.textSecondary)
        case .some(.meeting):
            Image(systemName: "mic")
                .font(.system(size: 15))
                .foregroundStyle(Theme.textSecondary)
        case .some(.unknown), .none:
            Image(systemName: "circle")
                .font(.system(size: 16))
                .foregroundStyle(Theme.textTertiary)
        }
    }

    // MARK: - second line

    @ViewBuilder
    private var subLine: some View {
        switch task.state {
        case .ready:
            statusText("Ready for review", color: Theme.ready, summary: task.summary)
        case .needsInput:
            statusText("Waiting on you", color: taskNeedsAmber, summary: task.summary)
        case .working:
            statusText("Working", color: Theme.link, summary: task.summary)
        default:
            let text = task.summary.isEmpty ? task.note : task.summary
            if !text.isEmpty {
                Text(text)
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
                    .lineLimit(1)
            } else if task.state == .done {
                Text("Resolved")
                    .font(.footnote)
                    .foregroundStyle(Theme.textSecondary)
            }
        }
    }

    private func statusText(_ status: String, color: Color, summary: String) -> some View {
        HStack(spacing: 0) {
            Text(status)
                .foregroundStyle(color)
            if !summary.isEmpty {
                Text(" · \(summary)")
                    .foregroundStyle(Theme.textSecondary)
            }
        }
        .font(.footnote)
        .lineLimit(1)
    }
}

/// Stub tasks for the preview; no network.
private enum TaskRowPreviewStub {
    static func tasks() -> [TaskItem] {
        let now = Int(Date().timeIntervalSince1970 * 1000)
        return [
            TaskItem(id: "t1", botId: "b1", title: "Renew the domain", state: .todo, note: "", area: .work, updatedAt: now, summary: "Expires Friday", important: true),
            TaskItem(id: "t2", botId: "b1", title: "Quarterly report", state: .ready, note: "", area: .work, updatedAt: now, summary: "Draft is ready"),
            TaskItem(id: "t3", botId: "b1", title: "Book the offsite", state: .needsInput, note: "", area: nil, updatedAt: now, summary: "Needs a budget answer"),
            TaskItem(id: "t4", botId: "b1", title: "Deploy the fix", state: .working, note: "", area: .work, updatedAt: now, summary: "Running tests"),
        ]
    }
}

#Preview {
    VStack(spacing: Spacing.m) {
        ForEach(TaskRowPreviewStub.tasks(), id: \.id) { task in
            TaskRow(task: task) { _ in }
                .padding(.horizontal)
        }
    }
    .padding(.vertical)
    .background(Theme.background)
}
