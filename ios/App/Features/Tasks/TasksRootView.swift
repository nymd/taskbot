import SwiftUI
import TaskbotKit

/// A wrapper to differentiate push-link navigation from other String-based destinations.
struct LinkedTask: Hashable, Identifiable {
    let id: String
}

/// The Tasks tab: the task list, with the detail pushed through `navigationDestination`.
/// The shell wraps this in a `NavigationStack`, so no stack is added here.
struct TasksRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = TasksModel()
    @State private var linkedTask: LinkedTask?
    @State private var path = NavigationPath()
    @Binding var selectedTab: Tab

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
        await model.reload()
        path = NavigationPath()
        if model.task(id: id) != nil, session.pendingLink == PushLink(kind: .task, id: id) {
            linkedTask = LinkedTask(id: id)
        }
        if session.pendingLink == PushLink(kind: .task, id: id) {
            session.pendingLink = nil
        }
    }
}

#Preview {
    TasksRootView(selectedTab: .constant(.tasks))
        .environment(AppSession())
}
