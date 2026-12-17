import SwiftUI
import GrokbotKit

/// The task list: segmented control, area filter, search, sections and rows.
struct TaskListView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase

    let model: TasksModel

    @State private var search = ""
    @State private var tab: TaskListTab = .all
    @State private var areaFilter: TaskAreaFilter = .all
    @State private var sectionOverrides: [TaskSectionKey: Bool] = [:]
    @State private var suggestedExpanded = false
    @State private var showNewTask = false
    @State private var pushedTaskID: String?
    @State private var deleteTarget: TaskItem?
    @State private var actionError: String?

    private var sections: [TaskSection] {
        TasksModel.sections(from: model.tasks, tab: tab, area: areaFilter, search: search)
    }

    private var searching: Bool {
        TasksModel.isSearching(search)
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker("Task views", selection: $tab) {
                Text("All").tag(TaskListTab.all)
                Text("Suggested").tag(TaskListTab.suggested)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(.horizontal, Spacing.l)
            .padding(.top, Spacing.s)
            .padding(.bottom, Spacing.xs)

            if let error = actionError ?? model.loadError {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Spacing.l)
                    .padding(.bottom, Spacing.s)
            }

            listContent
        }
        .navigationTitle("Tasks")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                areaFilterMenu
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    showNewTask = true
                } label: {
                    Image(systemName: "plus")
                }
                .accessibilityLabel("New task")
            }
        }
        .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .automatic), prompt: "Search tasks")
        .sheet(isPresented: $showNewTask) {
            NewTaskSheet(model: model) { task in
                showNewTask = false
                pushedTaskID = task.id
            }
        }
        .confirmationDialog(
            "Delete this task?",
            isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                if let task = deleteTarget {
                    deleteTarget = nil
                    remove(task)
                }
            }
            Button("Cancel", role: .cancel) {
                deleteTarget = nil
            }
        } message: {
            if let task = deleteTarget {
                Text(task.title)
            }
        }
        .background(hiddenPushLink)
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            if case .signedIn(let client) = session.state {
                model.setClient(client)
            }
            Task { await model.reload() }
        }
        .onDisappear {
            model.stopPolling()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await model.reload() }
            }
        }
    }

    // MARK: - list

    @ViewBuilder
    private var listContent: some View {
        if model.isLoading && model.tasks.isEmpty {
            ProgressView("Loading…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if sections.allSatisfy({ $0.items.isEmpty }) {
            EmptyStateView(
                symbol: "checklist",
                title: searching ? "No tasks match your search." : "No tasks yet.",
                message: nil
            )
        } else {
            List {
                ForEach(sections) { section in
                    Section {
                        if isOpen(section.key, count: section.items.count) {
                            ForEach(visibleItems(section), id: \.id) { task in
                                NavigationLink(value: task.id) {
                                    TaskRow(task: task) { started in
                                        startTask(started)
                                    }
                                }
                                .swipeActions(edge: .trailing) {
                                    Button(role: .destructive) {
                                        deleteTarget = task
                                    } label: {
                                        Label("Delete", systemImage: "trash")
                                    }
                                    Button {
                                        complete(task)
                                    } label: {
                                        Label("Done", systemImage: "checkmark")
                                    }
                                    .tint(Theme.ready)
                                }
                            }
                            if hiddenCount(section) > 0 {
                                Button {
                                    suggestedExpanded = true
                                } label: {
                                    Text("Show \(hiddenCount(section)) more")
                                        .font(.subheadline)
                                        .foregroundStyle(Theme.link)
                                        .frame(maxWidth: .infinity, alignment: .center)
                                        .padding(.vertical, Spacing.xs)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Show \(hiddenCount(section)) more suggested tasks")
                            }
                        }
                    } header: {
                        Button {
                            toggle(section.key, count: section.items.count)
                        } label: {
                            HStack(spacing: Spacing.s) {
                                SectionHeader(title: section.title, count: section.items.count)
                                Image(systemName: isOpen(section.key, count: section.items.count) ? "chevron.down" : "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.textTertiary)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint(section.key == .resolved ? "Toggle the resolved section" : "Toggle the \(section.title) section")
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .refreshable {
                await model.reload()
            }
        }
    }

    // MARK: - programmatic push (Start from a row, a new task)

    private var hiddenPushLink: some View {
        ZStack {
            NavigationLink(isActive: Binding(
                get: { pushedTaskID != nil },
                set: { active in
                    if !active { pushedTaskID = nil }
                }
            )) {
                if let taskID = pushedTaskID {
                    TaskDetailView(taskID: taskID, model: model)
                } else {
                    EmptyView()
                }
            } label: {
                EmptyView()
            }
        }
        .frame(width: 0, height: 0)
        .hidden()
    }

    // MARK: - sections

    private func isOpen(_ key: TaskSectionKey, count: Int) -> Bool {
        if searching { return true }
        if let override = sectionOverrides[key] { return override }
        return !(key == .resolved && count > 4)
    }

    private func toggle(_ key: TaskSectionKey, count: Int) {
        sectionOverrides[key] = !isOpen(key, count: count)
    }

    private func visibleItems(_ section: TaskSection) -> [TaskItem] {
        if section.key == .suggested && !searching && !suggestedExpanded {
            return Array(section.items.prefix(3))
        }
        return section.items
    }

    private func hiddenCount(_ section: TaskSection) -> Int {
        section.items.count - visibleItems(section).count
    }

    // MARK: - actions

    private func startTask(_ task: TaskItem) {
        Task {
            do {
                let updated = try await model.start(id: task.id)
                actionError = nil
                pushedTaskID = updated.id
            } catch {
                actionError = TasksModel.errorMessage(from: error, fallback: "Couldn't start the task.")
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    private func complete(_ task: TaskItem) {
        Task {
            do {
                try await model.complete(id: task.id)
                actionError = nil
            } catch {
                actionError = TasksModel.errorMessage(from: error, fallback: "Could not mark the task resolved.")
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    private func remove(_ task: TaskItem) {
        Task {
            do {
                try await model.delete(id: task.id)
                actionError = nil
            } catch {
                actionError = TasksModel.errorMessage(from: error, fallback: "Could not delete the task.")
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    private var areaFilterMenu: some View {
        Menu {
            Button {
                areaFilter = .all
            } label: {
                Label("All areas", systemImage: areaFilter == .all ? "checkmark" : "circle")
            }
            Button {
                areaFilter = .work
            } label: {
                Label("Work", systemImage: areaFilter == .work ? "checkmark" : "circle")
            }
            Button {
                areaFilter = .personal
            } label: {
                Label("Personal", systemImage: areaFilter == .personal ? "checkmark" : "circle")
            }
        } label: {
            Image(systemName: "line.3.horizontal.decrease.circle")
        }
        .accessibilityLabel("Filter tasks by area")
    }
}

/// Stub tasks for the preview; no network.
@MainActor
private enum TaskListPreviewStub {
    static func model() -> TasksModel {
        let model = TasksModel()
        let now = Int(Date().timeIntervalSince1970 * 1000)
        model.replace(TaskItem(
            id: "t1", botId: "b1", title: "Renew the domain before Friday", state: .todo,
            note: "", area: .work, updatedAt: now, summary: "Expires Friday", important: true
        ))
        model.replace(TaskItem(
            id: "t2", botId: "b1", title: "Reply to the landlord", state: .todo,
            note: "", area: .personal, updatedAt: now - 3_600_000
        ))
        model.replace(TaskItem(
            id: "t3", botId: "b1", title: "Quarterly report draft", state: .ready,
            note: "", area: .work, updatedAt: now - 7_200_000, summary: "Waiting for your review"
        ))
        model.replace(TaskItem(
            id: "t4", botId: "b1", title: "Book the team offsite", state: .needsInput,
            note: "", area: nil, updatedAt: now - 10_800_000, summary: "Needs a budget answer"
        ))
        model.replace(TaskItem(
            id: "t5", botId: "b1", title: "Archive old invoices", state: .done,
            note: "", area: .work, updatedAt: now - 86_400_000
        ))
        return model
    }
}

#Preview {
    NavigationStack {
        TaskListView(model: TaskListPreviewStub.model())
    }
    .environment(AppSession())
}
