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
    @State private var selectedTab: Tab = .needsYou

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
        .task {
            session.start()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                session.sceneBecameActive()
            }
        }
    }

    private var signedInShell: some View {
        TabView(selection: $selectedTab) {
            NeedsYouRootView(selectedTab: $selectedTab)
                .tabItem {
                    Label("Needs you", systemImage: "tray")
                }
                .badge(session.inbox.badge)
                .tag(Tab.needsYou)

            TasksRootView(selectedTab: $selectedTab)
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
        .onChange(of: session.state, initial: true) { _, state in
            if case .signedIn = state {
                UIApplication.shared.registerForRemoteNotifications()
            }
        }
        .onChange(of: session.pendingLink, initial: true) { _, link in
            guard let link else { return }
            switch link.kind {
            case .approval, .inbox:
                selectedTab = .needsYou
            case .task:
                selectedTab = .tasks
            case .question:
                selectedTab = .chats
            }
        }
    }
}

#Preview {
    RootView()
        .environment(AppSession())
}
