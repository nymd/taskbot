import SwiftUI
import TaskbotKit

/// The Needs you list: open items grouped by priority, decisions first within a group.
struct NeedsYouView: View {
    @Environment(AppSession.self) private var session
    @Binding var notFoundMessage: String?

    @State private var actionError: String?
    @State private var declineTarget: InboxItem?
    @State private var snoozeTarget: InboxItem?

    var body: some View {
        List {
            if let actionError {
                Section {
                    HStack {
                        Text(actionError)
                            .font(.subheadline)
                            .foregroundStyle(Theme.danger)
                        Spacer()
                    }
                    .listRowBackground(Color.clear)
                }
            }
            if let notFoundMessage {
                Section {
                    HStack {
                        Text(notFoundMessage)
                            .font(.subheadline)
                            .foregroundStyle(Theme.textSecondary)
                        Spacer()
                    }
                    .listRowBackground(Color.clear)
                }
            }
            if let error = session.inbox.loadError {
                Section {
                    HStack {
                        Text(error)
                            .font(.subheadline)
                            .foregroundStyle(Theme.textSecondary)
                        Spacer()
                        SecondaryButton(title: "Retry") {
                            Task { await session.inbox.reload() }
                        }
                        .frame(width: 90)
                    }
                    .listRowBackground(Color.clear)
                }
            }
            ForEach(groups, id: \.title) { group in
                Section {
                    ForEach(group.items) { item in
                        NavigationLink(value: item) {
                            InboxItemRow(item: item)
                        }
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            rowSwipeActions(for: item)
                        }
                    }
                } header: {
                    SectionHeader(title: group.title, count: group.items.count)
                }
            }
            if session.inbox.items.isEmpty && session.inbox.loadError == nil && !session.inbox.isLoading {
                Section {
                    EmptyStateView(symbol: "star", title: "Nothing needs you")
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .refreshable {
            await session.inbox.reload()
        }
        .navigationTitle("Needs you")
        .navigationBarTitleDisplayMode(.large)
        .navigationDestination(for: InboxItem.self) { item in
            InboxItemDetailView(itemID: item.id)
        }
        .confirmationDialog(
            "Decline this request?",
            isPresented: Binding(get: { declineTarget != nil }, set: { if !$0 { declineTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Decline", role: .destructive) {
                if let item = declineTarget {
                    declineTarget = nil
                    update(item.id, status: .dismissed)
                }
            }
            Button("Cancel", role: .cancel) {
                declineTarget = nil
            }
        } message: {
            if let item = declineTarget {
                Text(item.title)
            }
        }
        .confirmationDialog(
            "Snooze until when?",
            isPresented: Binding(get: { snoozeTarget != nil }, set: { if !$0 { snoozeTarget = nil } }),
            titleVisibility: .visible
        ) {
            ForEach(InboxActions.snoozeTargets(), id: \.label) { target in
                Button(target.label) {
                    if let item = snoozeTarget {
                        snoozeTarget = nil
                        update(item.id, status: .snoozed, snoozedUntil: target.at)
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                snoozeTarget = nil
            }
        } message: {
            if let item = snoozeTarget {
                Text(item.title)
            }
        }
        .task {
            await session.inbox.reload()
        }
    }

    @ViewBuilder
    private func rowSwipeActions(for item: InboxItem) -> some View {
        if InboxActions.isApproval(source: item.source) {
            Button {
                declineTarget = item
            } label: {
                Label("Decline", systemImage: "xmark")
            }
            .tint(Theme.danger)

            snoozeActions(for: item)
        } else {
            Group {
                Button {
                    update(item.id, status: .done)
                } label: {
                    Label("Done", systemImage: "checkmark")
                }
                .tint(Theme.ready)

                Button {
                    update(item.id, status: .dismissed)
                } label: {
                    Label("Dismiss", systemImage: "xmark")
                }
                .tint(Theme.textSecondary)

                snoozeActions(for: item)
            }
        }
    }

    private func snoozeActions(for item: InboxItem) -> some View {
        Button {
            snoozeTarget = item
        } label: {
            Label("Snooze", systemImage: "clock")
        }
        .tint(Theme.textSecondary)
    }

    private func update(_ id: String, status: InboxStatus, snoozedUntil: Int? = nil) {
        Task {
            do {
                try await session.inbox.update(id, status: status, snoozedUntil: snoozedUntil)
                actionError = nil
            } catch {
                actionError = "Could not update this item."
            }
        }
    }

    private struct InboxGroup: Identifiable {
        let title: String
        let items: [InboxItem]
        var id: String { title }
    }

    private var groups: [InboxGroup] {
        let items = session.inbox.items
        var result: [InboxGroup] = []
        for (title, priority) in [("Urgent", InboxPriority.urgent), ("Normal", InboxPriority.normal), ("Low", InboxPriority.low)] {
            let inGroup = items
                .filter { $0.priority == priority }
                .sorted { lhs, rhs in
                    let left = InboxActions.isApproval(source: lhs.source) || lhs.kind == .decision
                    let right = InboxActions.isApproval(source: rhs.source) || rhs.kind == .decision
                    if left != right { return left }
                    return lhs.createdAt > rhs.createdAt
                }
            if !inGroup.isEmpty {
                result.append(InboxGroup(title: title, items: inGroup))
            }
        }
        return result
    }
}

/// One inbox row: area stripe, kind label, title, body preview, relative time.
struct InboxItemRow: View {
    let item: InboxItem

    var body: some View {
        HStack(spacing: 0) {
            Rectangle()
                .fill(item.area.map(Theme.areaColor) ?? Theme.textTertiary)
                .frame(width: 3)
            VStack(alignment: .leading, spacing: Spacing.xs) {
                HStack(spacing: Spacing.s) {
                    StatusPill(
                        text: InboxActions.isApproval(source: item.source) || item.kind == .decision ? "Decision" : InboxActions.kindLabel(item.kind),
                        tone: item.priority == .urgent ? .urgent : .neutral
                    )
                    if InboxActions.isApproval(source: item.source) {
                        StatusPill(text: "Approval")
                    }
                    Spacer()
                    Text(Formatting.relativeShort(item.createdAt))
                        .font(.caption)
                        .foregroundStyle(Theme.textTertiary)
                }
                Text(item.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(2)
                if !item.body.isEmpty {
                    Text(item.body)
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                        .lineLimit(2)
                }
                if let dueAt = item.dueAt {
                    Text(Formatting.dueLabel(dueAt))
                        .font(.caption)
                        .foregroundStyle(Theme.textTertiary)
                }
            }
            .padding(.leading, Spacing.m)
        }
        .padding(.vertical, Spacing.xs)
        .listRowInsets(EdgeInsets(top: Spacing.xs, leading: 0, bottom: Spacing.xs, trailing: 0))
    }
}

#Preview {
    NavigationStack {
        NeedsYouView(notFoundMessage: .constant(nil))
            .environment(AppSession())
    }
}
