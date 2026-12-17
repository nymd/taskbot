import SwiftUI
import GrokbotKit

/// The Tasks tab: the task list, with the detail pushed through `navigationDestination`.
/// The shell wraps this in a `NavigationStack`, so no stack is added here.
struct TasksRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = TasksModel()

    var body: some View {
        TaskListView(model: model)
            .navigationDestination(for: String.self) { taskID in
                TaskDetailView(taskID: taskID, model: model)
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
    }

    private var isSignedIn: Bool {
        if case .signedIn = session.state { return true }
        return false
    }

    private func connect() async {
        guard case .signedIn(let client) = session.state else { return }
        model.setClient(client)
        await model.reload()
    }
}

#Preview {
    TasksRootView()
        .environment(AppSession())
}
