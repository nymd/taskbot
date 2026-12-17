import SwiftUI
import TaskbotKit

/// A wrapper to differentiate push-link navigation from other String-based destinations.
struct LinkedTask: Hashable, Identifiable {
    let id: String
}

/// The Tasks tab: the task list, with the detail pushed through `navigationDestination`.
struct TasksRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @Binding var selectedTab: Tab
    @State private var model = TasksModel()
    @State private var linkedTask: LinkedTask?
    @State private var path = NavigationPath()
    /// Reload-pass watermark taken when a link arrives; only a reload pass started after it
    /// and succeeding may resolve the link.
    @State private var linkPassWatermark = 0

    var body: some View {
        NavigationStack(path: $path) {
            TaskListView(model: model)
                .navigationDestination(for: String.self) { taskID in
                    TaskDetailView(taskID: taskID, model: model)
                }
                .navigationDestination(item: $linkedTask) { linked in
                    TaskDetailView(taskID: linked.id, model: model)
                        .id(linked.id)
                }
                .task {
                    await connect()
                }
                .onChange(of: isSignedIn) { _, signedIn in
                    if signedIn {
                        Task { await connect() }
                    } else {
                        model.setClient(nil)
                        model.stopPolling()
                    }
                }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active, isSignedIn {
                        Task { await connect() }
                    }
                }
                .onChange(of: session.pendingLink, initial: true) { _, link in
                    guard let link, link.kind == .task else { return }
                    Task { await openLinkedTask(link.id) }
                }
                .onChange(of: model.isLoading) { _, loading in
                    if !loading {
                        retryPendingLink()
                    }
                }
        }
        .onAppear {
            model.setTabVisible(true)
        }
        .onDisappear {
            model.setTabVisible(false)
        }
    }

    private var isSignedIn: Bool {
        session.isSignedIn
    }

    private func connect() async {
        guard case .signedIn(let client) = session.state else { return }
        model.setClient(client)
        await model.reload()
    }

    private func openLinkedTask(_ id: String) async {
        guard case .signedIn(let client) = session.state else { return }
        model.setClient(client)
        model.linkMessage = nil
        // Only a reload pass started after the link arrived may resolve it; a pass already
        // running (or a cancelled one) must not count.
        linkPassWatermark = model.currentReloadPass()
        let loaded = await model.reload()
        path = NavigationPath()
        guard session.pendingLink == PushLink(kind: .task, id: id), loaded else { return }
        guard model.lastSuccessfulReloadPass > linkPassWatermark else { return }
        finishLinkedTask(id)
    }

    private func finishLinkedTask(_ id: String) {
        guard session.pendingLink == PushLink(kind: .task, id: id) else { return }
        if model.task(id: id) != nil {
            linkedTask = LinkedTask(id: id)
        } else {
            model.linkMessage = "Could not find that item."
        }
        session.pendingLink = nil
    }

    /// Re-runs a kept task link after a later successful load (foreground or pull-to-refresh).
    /// Only a reload pass that started after the link arrived and succeeded counts; a reload
    /// already in flight when the link arrived, or a cancelled one, leaves the link pending.
    private func retryPendingLink() {
        guard let link = session.pendingLink, link.kind == .task else { return }
        guard model.loadError == nil else { return }
        guard model.lastSuccessfulReloadPass > linkPassWatermark else { return }
        path = NavigationPath()
        finishLinkedTask(link.id)
    }
}

#Preview {
    TasksRootView(selectedTab: .constant(.tasks))
        .environment(AppSession())
}
