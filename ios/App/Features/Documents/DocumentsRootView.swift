import SwiftUI
import TaskbotKit

/// The Documents tab: the document list, with the detail pushed through `navigationDestination`.
/// The More tab wraps this in its `NavigationStack`, so no stack is added here.
struct DocumentsRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = DocumentsModel()
    @State private var deleteTarget: DeliverableSummary?

    var body: some View {
        List {
            if let error = model.actionError ?? model.loadError {
                Section {
                    errorBanner(error)
                }
            }
            if !model.hasLoaded && model.loadError == nil {
                Section {
                    ProgressView("Loading…")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, Spacing.l)
                }
            } else if model.hasLoaded && model.documents.isEmpty && model.loadError == nil {
                Section {
                    EmptyStateView(symbol: "doc.text.magnifyingglass", title: "No documents yet.", message: nil)
                }
            }
            ForEach(model.documents, id: \.id) { document in
                NavigationLink(value: document.id) {
                    DocumentsRow(document: document)
                }
                .swipeActions {
                    Button(role: .destructive) {
                        // Only ask for confirmation; the row stays until the model actually
                        // deletes it, so a cancelled dialog does not lose the row.
                        deleteTarget = document
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                    .tint(Theme.danger)
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .refreshable {
            await model.reload()
        }
        .navigationTitle("Documents")
        .navigationDestination(for: String.self) { id in
            DocumentDetailView(documentID: id, model: model)
        }
        .confirmationDialog(
            "Delete this document?",
            isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                if let target = deleteTarget {
                    deleteTarget = nil
                    Task {
                        if let message = await model.delete(id: target.id) {
                            model.actionError = message
                        }
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                deleteTarget = nil
            }
        } message: {
            if let target = deleteTarget {
                Text(target.title)
            }
        }
        .background(Color.clear)
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            if case .signedIn(let client) = session.state {
                model.setClient(client)
            }
        }
        .task {
            await model.reload()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await model.reload() }
            }
        }
    }

    private func errorBanner(_ error: String) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            Text(error)
                .font(.footnote)
                .foregroundStyle(Theme.danger)
            Button("Retry") {
                Task { await model.reload() }
            }
            .font(.footnote.weight(.medium))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// One list row: title, version chip, the "Waiting for you" mark when the newest version is
/// proposed, and the updated time.
private struct DocumentsRow: View {
    let document: DeliverableSummary

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            Text(document.title)
                .font(.body.weight(.medium))
                .foregroundStyle(Theme.textPrimary)
            HStack(spacing: Spacing.s) {
                Text("v\(document.latestVersion)")
                    .font(.caption)
                    .foregroundStyle(Theme.textSecondary)
                    .padding(.horizontal, Spacing.s)
                    .padding(.vertical, 2)
                    .background(Theme.elevated, in: Capsule())
                if document.latestStatus == .proposed {
                    Text("Waiting for you")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.link)
                        .padding(.horizontal, Spacing.s)
                        .padding(.vertical, 2)
                        .background(Theme.link.opacity(0.12), in: Capsule())
                }
                Text(Formatting.relativeShort(document.updatedAt))
                    .font(.caption)
                    .foregroundStyle(Theme.textTertiary)
            }
        }
        .padding(.vertical, Spacing.xs + 2)
    }
}

#Preview {
    DocumentsRootView()
        .environment(AppSession())
}
