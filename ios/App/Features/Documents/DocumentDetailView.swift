import SwiftUI
import TaskbotKit

/// One document's detail: a version picker, the selected version's origin, status, created time,
/// its rendered body, Accept (only when proposed) and Delete. The shared model can hold another
/// document's detail, so everything here is gated on `detail.item.id` matching this screen's id.
struct DocumentDetailView: View {
    let documentID: String
    let model: DocumentsModel

    @State private var deleteTarget: DeliverableSummary?
    @State private var deleteError: String?
    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss

    /// The detail, but only while it belongs to this screen's document.
    private var detail: DeliverableDetailResponse? {
        guard let detail = model.detail, detail.item.id == documentID else { return nil }
        return detail
    }

    /// Failed actions (Accept, Delete) shown here, only while they belong to this screen's id.
    @State private var actionError: DocumentsModel.DocumentActionError?

    private var detailError: String? {
        if let actionError, actionError.id == documentID {
            return actionError.message
        }
        return model.detailError ?? deleteError
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.l) {
                content
                if let detailError {
                    errorBanner(detailError)
                }
            }
            .padding(Spacing.l)
        }
        .background(Theme.background)
        .navigationTitle(detail?.item.title ?? "Document")
        .confirmationDialog(
            "Delete this document?",
            isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete", role: .destructive) {
                deleteTarget = nil
                remove()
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
            model.beginAction()
            await model.loadDetail(id: documentID)
        }
    }

    @ViewBuilder
    private var content: some View {
        if let detail {
            versionPicker(detail)
            if let version = model.currentVersion {
                metaRow(version)
                DocumentsBodyView(text: version.text)
                actionRow(version)
            }
        } else if model.isDetailLoading {
            ProgressView("Loading…")
                .frame(maxWidth: .infinity)
                .padding(.top, Spacing.xl)
        } else if detailError != nil {
            EmptyStateView(symbol: "doc.text.magnifyingglass", title: "Could not load the document.", message: nil)
        }
    }

    private func errorBanner(_ error: String) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            Text(error)
                .font(.footnote)
                .foregroundStyle(Theme.danger)
            Button("Retry") {
                model.beginAction()
                Task { await model.loadDetail(id: documentID) }
            }
            .font(.footnote.weight(.medium))
        }
    }

    private func versionPicker(_ detail: DeliverableDetailResponse) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            Text("Version")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.textSecondary)
            Picker("Version", selection: Binding(
                get: { model.selectedVersion ?? 0 },
                set: { model.selectVersion($0) }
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
                text: statusLabel(version.status),
                tone: version.status == .proposed ? .link : (version.status == .accepted ? .ready : .neutral)
            )
            Text(Formatting.relativeShort(version.createdAt))
                .font(.caption)
                .foregroundStyle(Theme.textTertiary)
        }
    }

    private func statusLabel(_ status: DeliverableStatus) -> String {
        switch status {
        case .proposed: return "Proposed"
        case .accepted: return "Accepted"
        case .unknown: return "Unknown"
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
                    actionError = nil
                    model.beginAction()
                    Task {
                        do {
                            try await model.acceptVersion(id: documentID, version: version.version)
                        } catch {
                            actionError = DocumentsModel.DocumentActionError(
                                id: documentID,
                                message: DocumentsModel.errorMessage(from: error, fallback: "Could not accept the version.")
                            )
                        }
                    }
                }
            }
            SecondaryButton(title: "Delete", role: .destructive) {
                deleteTarget = DeliverableSummary(id: documentID, title: detail?.item.title ?? "Document", latestVersion: 0, latestStatus: .unknown, updatedAt: 0)
            }
        }
    }

    private func remove() {
        deleteError = nil
        model.beginAction()
        Task {
            if let message = await model.delete(id: documentID) {
                deleteError = message
            } else {
                dismiss()
            }
        }
    }
}

#Preview {
    NavigationStack {
        DocumentDetailView(documentID: "dlv_1", model: DocumentsModel())
    }
    .environment(AppSession())
}
