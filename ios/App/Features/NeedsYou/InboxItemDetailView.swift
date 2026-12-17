import SwiftUI
import TaskbotKit

/// The full view of one inbox item: title, body, recommendation, area and the item's actions.
struct InboxItemDetailView: View {
    @Environment(AppSession.self) private var session
    let item: InboxItem

    @State private var errorText: String?
    @State private var busy = false

    private var isApproval: Bool {
        InboxActions.isApproval(source: item.source)
    }

    private var isUnreviewable: Bool {
        InboxActions.isUnreviewable(source: item.source, body: item.body)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.l) {
                VStack(alignment: .leading, spacing: Spacing.s) {
                    Text(item.title)
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(Theme.textPrimary)
                    HStack(spacing: Spacing.s) {
                        StatusPill(
                            text: isApproval || item.kind == .decision ? "Decision" : InboxActions.kindLabel(item.kind),
                            tone: item.priority == .urgent ? .urgent : .neutral
                        )
                        Text(Formatting.relativeShort(item.createdAt))
                            .font(.caption)
                            .foregroundStyle(Theme.textTertiary)
                    }
                }

                if isUnreviewable {
                    Text("This request is too large to review here. Answer it in the chat.")
                        .font(.subheadline)
                        .foregroundStyle(Theme.textSecondary)
                } else if !item.body.isEmpty {
                    Text(item.body)
                        .font(.body)
                        .foregroundStyle(Theme.textPrimary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                if !isUnreviewable && !item.recommendation.isEmpty {
                    Card {
                        Text("Recommendation")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(Theme.textTertiary)
                        Text(item.recommendation)
                            .font(.subheadline)
                            .foregroundStyle(Theme.textPrimary)
                            .textSelection(.enabled)
                    }
                }

                HStack(spacing: Spacing.m) {
                    AreaMenu(item: item)
                    Spacer()
                    if !isUnreviewable {
                        Text("Source: \(item.source)")
                            .font(.caption)
                            .foregroundStyle(Theme.textTertiary)
                    }
                }

                if let dueAt = item.dueAt {
                    Text(Formatting.dueLabel(dueAt))
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                }

                if let errorText {
                    Text(errorText)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                }

                if isApproval && isUnreviewable {
                    SecondaryButton(title: "Decline", enabled: !busy) {
                        decline()
                    }
                } else if isApproval {
                    NavigationLink {
                        ApprovalDetailContainerView(item: item)
                    } label: {
                        Text("Review the request")
                            .font(.body.weight(.medium))
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: 44)
                            .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))
                            .overlay(
                                RoundedRectangle(cornerRadius: Radii.small)
                                    .stroke(Theme.border, lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    SecondaryButton(title: "Decline", enabled: !busy) {
                        decline()
                    }
                    snoozeMenu
                } else {
                    HStack(spacing: Spacing.m) {
                        SecondaryButton(title: "Done", enabled: !busy) {
                            run { try await session.inbox.update(item.id, status: .done) }
                        }
                        SecondaryButton(title: "Dismiss", enabled: !busy) {
                            run { try await session.inbox.update(item.id, status: .dismissed) }
                        }
                    }
                    snoozeMenu
                }
            }
            .padding(Spacing.l)
        }
        .background(Theme.background)
        .navigationTitle("Needs you")
        .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder
    private var snoozeMenu: some View {
        Menu {
            ForEach(InboxActions.snoozeTargets(), id: \.label) { target in
                Button(target.label) {
                    run { try await session.inbox.update(item.id, status: .snoozed, snoozedUntil: target.at) }
                }
            }
        } label: {
            Text("Snooze")
                .font(.body.weight(.medium))
                .frame(maxWidth: .infinity)
                .frame(minHeight: 44)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))
                .overlay(
                    RoundedRectangle(cornerRadius: Radii.small)
                        .stroke(Theme.border, lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
        .disabled(busy)
    }

    private func decline() {
        run { try await session.inbox.update(item.id, status: .dismissed) }
    }

    private func run(_ work: @escaping @Sendable () async throws -> Void) {
        busy = true
        errorText = nil
        Task {
            defer { busy = false }
            do {
                try await work()
            } catch {
                errorText = "Could not update this item."
            }
        }
    }
}

/// The area picker offering only Work, Personal and None.
struct AreaMenu: View {
    @Environment(AppSession.self) private var session
    let item: InboxItem

    @State private var errorText: String?

    var body: some View {
        Menu {
            Button("Work") { set(.work) }
            Button("Personal") { set(.personal) }
            Button("None") { set(nil) }
        } label: {
            AreaTag(area: item.area)
        }
        .buttonStyle(.plain)
        .overlay(alignment: .top) {
            if let errorText {
                Text(errorText)
                    .font(.caption2)
                    .foregroundStyle(Theme.danger)
            }
        }
    }

    private func set(_ area: Area?) {
        errorText = nil
        Task {
            do {
                try await session.inbox.setArea(item.id, area: area)
            } catch {
                errorText = "Could not set the area."
            }
        }
    }
}

#Preview {
    NavigationStack {
        InboxItemDetailView(
            item: InboxItem(
                id: "1", botId: nil, kind: .decision, priority: .urgent,
                title: "Preview decision", body: "Preview body", recommendation: "Preview recommendation",
                source: "approval", dedupeKey: "approval:abc", dueAt: nil,
                status: .open, snoozedUntil: nil, area: .work,
                createdAt: Int(Date().timeIntervalSince1970 * 1000),
                updatedAt: Int(Date().timeIntervalSince1970 * 1000)
            )
        )
        .environment(AppSession())
    }
}
