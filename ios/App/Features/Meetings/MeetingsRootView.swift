import SwiftUI
import TaskbotKit

/// The Meetings screen: the list, with the detail pushed through `navigationDestination`.
/// The More tab owns the `NavigationStack`, so no stack is added here.
struct MeetingsRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = MeetingsModel()
    @State private var opened: MeetingTarget?

    var body: some View {
        MeetingListView(model: model, opened: $opened)
            .navigationDestination(item: $opened) { target in
                MeetingDetailView(meetingID: target.id, model: model, opened: $opened)
            }
            .task {
                model.onUnauthorized = { session.handleUnauthorized() }
                await reload()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active {
                    Task { await reload() }
                }
            }
            .task(id: session.isSignedIn) {
                await listenToEvents()
            }
    }

    private func reload() async {
        guard case .signedIn(let client) = session.state else { return }
        model.setClient(client)
        await model.reload()
    }

    /// A `meetings` event means the pipeline moved: reload the list and, when a meeting is open,
    /// its detail.
    private func listenToEvents() async {
        guard case .signedIn = session.state else { return }
        for await event in session.events() {
            switch event {
            case .meetings:
                guard case .signedIn(let client) = session.state else { continue }
                model.setClient(client)
                await model.reload()
                if opened != nil {
                    await model.loadDetail()
                }
            default:
                break
            }
        }
    }
}

#Preview {
    NavigationStack {
        MeetingsRootView()
    }
    .environment(AppSession())
}
