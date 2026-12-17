import SwiftUI
import TaskbotKit

/// One document's detail: a version picker, the selected version's origin, status, created time,
/// its rendered body, Accept (only when proposed) and Delete.
struct DocumentDetailView: View {
    let documentID: String
    let model: DocumentsModel

    @State private var deleteTarget: DeliverableSummary?
    @Environment(AppSession.self) private var session

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.l) {
                if model.isLoading && model.detail == nil {
                    ProgressView("Loading…")
                        .frame(maxWidth: .infinity)
                        .padding(.top, Spacing.xl)
                } else if let error = model.loadError, model.detail == nil {
                    EmptyStateView(symbol: "doc.text.magnifyingglass", title: error, message: nil)
                } else if let detail = model.detail {
                    versionPicker(detail)
                    if let version = model.currentVersion {
                        metaRow(version)
                        DocumentsBodyView(text: version.text)
                        actionRow(version)
                    }
                }
                if let error = model.actionError {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                }
            }
            .padding(Spacing.l)
        }
        .background(Theme.background)
        .navigationTitle(model.detail?.item.title ?? "Document")
        .confirmationDialog(
            "Delete this document?",
            isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                if let target = deleteTarget {
                    deleteTarget = nil
                    remove(target)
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
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            if case .signedIn(let client) = session.state {
                model.setClient(client)
            }
        }
        .task(id: documentID) {
            await model.loadDetail(id: documentID)
        }
        .refreshable {
            await model.loadDetail(id: documentID)
        }
    }

    private func versionPicker(_ detail: DeliverableDetailResponse) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            Text("Version")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.textSecondary)
            Picker("Version", selection: Binding(
                get: { model.selectedVersion ?? 0 },
                set: { model.selectedVersion = $0 }
            )) {
                ForEach(detail.versions, id: \.version) { version in
                    Text(pickerLabel(version)).tag(version.version)
                }
            }
            .pickerStyle(.menu)
            .tint(Theme.textPrimary)
        }
    }

    private func pickerLabel(_ version: DeliverableVersion) -> String {
        "v\(version.version) — \(version.title)" + (version.status == .proposed ? " (proposed)" : "")
    }

    private func metaRow(_ version: DeliverableVersion) -> some View {
        HStack(spacing: Spacing.s) {
            StatusPill(text: originLabel(version.origin), tone: .neutral)
            StatusPill(
                text: version.status == .proposed ? "Proposed" : "Accepted",
                tone: version.status == .proposed ? .link : .ready
            )
            Text(Formatting.relativeShort(version.createdAt))
                .font(.caption)
                .foregroundStyle(Theme.textTertiary)
        }
    }

    private func originLabel(_ origin: DeliverableOrigin) -> String {
        switch origin {
        case .user: return "Yours"
        case .routine: return "Routine"
        case .self: return "Bot"
        case .unknown: return "Unknown"
        }
    }

    private func actionRow(_ version: DeliverableVersion) -> some View {
        HStack(spacing: Spacing.m) {
            if version.status == .proposed {
                PrimaryButton(title: "Accept") {
                    Task { await model.acceptVersion(id: documentID, version: version.version) }
                }
            }
            SecondaryButton(title: "Delete", role: .destructive) {
                deleteTarget = model.detail?.item
            }
        }
    }

    private func remove(_ document: DeliverableSummary) {
        Task {
            await model.delete(id: document.id)
        }
    }
}

#Preview {
    NavigationStack {
        DocumentDetailView(documentID: "dlv_1", model: DocumentsModel())
    }
    .environment(AppSession())
}
