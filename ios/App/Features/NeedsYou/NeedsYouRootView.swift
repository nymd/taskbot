import SwiftUI
import TaskbotKit

/// Wraps `NeedsYouView` and handles push-notification deep links into the Needs you tab.
struct NeedsYouRootView: View {
    @Environment(AppSession.self) private var session
    @Binding var selectedTab: Tab
    @State private var linkedItem: InboxItem?
    @State private var notFoundMessage: String?
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            NeedsYouView(notFoundMessage: $notFoundMessage)
                .navigationDestination(item: $linkedItem) { item in
                    InboxItemDetailView(itemID: item.id)
                        .id(item.id)
                }
                .onChange(of: session.pendingLink, initial: true) { _, link in
                    guard let link else { return }
                    guard link.kind == .approval || link.kind == .inbox else { return }
                    Task { await resolveInboxLink(link) }
                }
                .onChange(of: session.inbox.isLoading) { _, loading in
                    if !loading {
                        retryPendingLink()
                    }
                }
        }
    }

    private func resolveInboxLink(_ link: PushLink) async {
        notFoundMessage = nil
        await session.inbox.reload()
        await session.inbox.awaitInFlight()
        path = NavigationPath()
        guard session.pendingLink == link, session.inbox.loadError == nil else { return }
        finishInboxLink(link)
    }

    private func finishInboxLink(_ link: PushLink) {
        guard session.pendingLink == link else { return }
        if let item = session.inbox.items.first(where: { $0.id == link.id }) {
            linkedItem = item
        } else {
            notFoundMessage = "Could not find that item."
        }
        session.pendingLink = nil
    }

    /// Re-runs a kept inbox link after a later successful load (retry, foreground or pull-to-refresh).
    private func retryPendingLink() {
        guard let link = session.pendingLink else { return }
        guard link.kind == .approval || link.kind == .inbox else { return }
        guard session.inbox.loadError == nil else { return }
        path = NavigationPath()
        finishInboxLink(link)
    }
}

#Preview {
    NavigationStack {
        NeedsYouRootView(selectedTab: .constant(.needsYou))
            .environment(AppSession())
    }
}
