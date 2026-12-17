import SwiftUI
import UIKit
import TaskbotKit

/// Tab identifiers for the root `TabView`.
enum Tab: Hashable {
    case needsYou
    case tasks
    case chats
    case more
}

/// The app's root: a pairing gate around the tab shell.
struct RootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            switch session.state {
            case .signedOut:
                PairingView()
            case .signedIn:
                signedInShell
            }
        }
        .tint(Theme.link)
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                session.sceneBecameActive()
            }
        }
    }

    private var signedInShell: some View {
        @Bindable var session = session
        
        return TabView(selection: $session.selectedTab) {
            NeedsYouRootView(selectedTab: $session.selectedTab)
                .tabItem {
                    Label("Needs you", systemImage: "tray")
                }
                .badge(session.inbox.badge)
                .tag(Tab.needsYou)

            TasksRootView(selectedTab: $session.selectedTab)
                .tabItem {
                    Label("Tasks", systemImage: "checklist")
                }
                .tag(Tab.tasks)

            NavigationStack {
                ChatsRootView()
            }
            .tabItem {
                Label("Chats", systemImage: "bubble.left.and.bubble.right")
            }
            .tag(Tab.chats)

            NavigationStack {
                MoreRootView()
            }
            .tabItem {
                Label("More", systemImage: "ellipsis")
            }
            .tag(Tab.more)
        }
        .background(Theme.background)
        .safeAreaInset(edge: .top, spacing: 0) {
            if session.isOffline {
                OfflineBanner()
            }
        }
        .onChange(of: session.isSignedIn, initial: true) { _, signedIn in
            if signedIn {
                UIApplication.shared.registerForRemoteNotifications()
            }
        }
        .onChange(of: session.pendingLink, initial: true) { _, link in
            guard let link else { return }
            switch link.kind {
            case .approval, .inbox:
                session.selectedTab = .needsYou
            case .task:
                session.selectedTab = .tasks
            case .question:
                session.selectedTab = .chats
            }
        }
    }
}

#Preview {
    RootView()
        .environment(AppSession())
}
