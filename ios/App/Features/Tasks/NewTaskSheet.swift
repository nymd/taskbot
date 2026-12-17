import SwiftUI
import TaskbotKit

/// The "new task" sheet: a title field and a create action; on success the list pushes the detail.
struct NewTaskSheet: View {
    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss

    let model: TasksModel
    let onCreate: (TaskItem) -> Void

    @State private var title = ""
    @State private var isCreating = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Task title", text: $title, axis: .vertical)
                        .lineLimit(1...3)
                } footer: {
                    Text("The bot will pick it up and start working on it.")
                }
                if let error {
                    Section {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                    }
                }
            }
            .navigationTitle("New task")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") {
                        create()
                    }
                    .disabled(!canCreate)
                }
            }
        }
        .onAppear {
            if case .signedIn(let client) = session.state {
                model.setClient(client)
            }
        }
    }

    private var canCreate: Bool {
        !isCreating && !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func create() {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isCreating = true
        Task {
            do {
                let task = try await model.create(title: trimmed)
                error = nil
                onCreate(task)
            } catch is CancellationError {
            } catch {
                self.error = TasksModel.errorMessage(from: error, fallback: "Could not create the task.")
                model.handleUnauthorizedIfNeeded(error)
            }
            isCreating = false
        }
    }
}

#Preview {
    NewTaskSheet(model: TasksModel()) { _ in }
        .environment(AppSession())
}
