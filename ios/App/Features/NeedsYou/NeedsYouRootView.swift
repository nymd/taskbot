import SwiftUI
import TaskbotKit

/// Wraps `NeedsYouView` and handles push-notification deep links into the Needs you tab.
struct NeedsYouRootView: View {
    @Environment(AppSession.self) private var session
    @Binding var selectedTab: Tab
    @State private var linkedItemID: String?
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            NeedsYouView()
                .navigationDestination(item: $linkedItemID) { id in
                    if let item = session.inbox.items.first(where: { $0.id == id }) {
                        InboxItemDetailView(item: item)
                            .id(id)
                    } else {
                        NeedsYouView()
                            .id("needsyou-fallback-\(id)")
                    }
                }
                .onChange(of: session.pendingLink, initial: true) { _, link in
                    guard let link else { return }
                    guard link.kind == .approval || link.kind == .inbox else { return }
                    Task { await resolveInboxLink(link.id) }
                }
        }
    }

    private func resolveInboxLink(_ id: String) async {
        await session.inbox.reload()
        await session.inbox.awaitInFlight()
        path = NavigationPath()
        if session.inbox.items.contains(where: { $0.id == id }) {
            linkedItemID = id
        }
        session.pendingLink = nil
    }
}

#Preview {
    NavigationStack {
        NeedsYouRootView(selectedTab: .constant(.needsYou))
            .environment(AppSession())
    }
}
