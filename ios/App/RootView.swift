import SwiftUI
import GrokbotKit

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
        TabView {
            NavigationStack {
                NeedsYouView()
            }
            .tabItem {
                Label("Needs you", systemImage: "tray")
            }
            .badge(session.inbox.badge)
            NavigationStack {
                TasksRootView()
            }
            .tabItem {
                Label("Tasks", systemImage: "checklist")
            }

            NavigationStack {
                ChatsRootView()
            }
            .tabItem {
                Label("Chats", systemImage: "bubble.left.and.bubble.right")
            }

            NavigationStack {
                MoreRootView()
            }
            .tabItem {
                Label("More", systemImage: "ellipsis")
            }
        }
        .background(Theme.background)
        .safeAreaInset(edge: .top, spacing: 0) {
            if session.isOffline {
                OfflineBanner()
            }
        }
    }
}

#Preview {
    RootView()
        .environment(AppSession())
}
