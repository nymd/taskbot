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
        let loaded = await model.reload()
        path = NavigationPath()
        guard session.pendingLink == PushLink(kind: .task, id: id), loaded else { return }
        if model.task(id: id) != nil {
            linkedTask = LinkedTask(id: id)
        } else {
            model.linkMessage = "Could not find that item."
        }
        session.pendingLink = nil
    }
}

#Preview {
    TasksRootView(selectedTab: .constant(.tasks))
        .environment(AppSession())
}
