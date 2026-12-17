import Foundation
import Observation
import TaskbotKit

/// The app's Documents screen state: the fetched documents, the detail's versions and the actions.
@MainActor
@Observable
final class DocumentsModel {
    private(set) var documents: [DeliverableSummary] = []
    private(set) var detail: DeliverableDetailResponse?
    private(set) var selectedVersion: Int?
    private(set) var isLoading = false
    var loadError: String?
    var actionError: String?

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?

    func setClient(_ client: TaskbotClient?) {
        self.client = client
    }

    // MARK: - loading

    func reload() async {
        guard let client else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            documents = try await client.documents()
            loadError = nil
        } catch {
            loadError = Self.errorMessage(from: error, fallback: "Could not load documents.")
            handleUnauthorizedIfNeeded(error)
        }
    }

    func loadDetail(id: String) async {
        guard let client else { return }
        do {
            let response = try await client.document(id: id)
            detail = response
            if let selectedVersion, response.versions.contains(where: { $0.version == selectedVersion }) {
                // keep the user's choice
            } else {
                selectedVersion = response.versions.first?.version
            }
            loadError = nil
        } catch {
            detail = nil
            selectedVersion = nil
            loadError = Self.errorMessage(from: error, fallback: "Could not load the document.")
            handleUnauthorizedIfNeeded(error)
        }
    }

    /// Changes the selected version (from the version picker).
    func selectVersion(_ version: Int) {
        selectedVersion = version
    }

    /// The version the detail shows, when one is selected and loaded.
    var currentVersion: DeliverableVersion? {
        guard let selectedVersion else { return nil }
        return detail?.versions.first { $0.version == selectedVersion }
    }

    // MARK: - actions

    func acceptVersion(id: String, version: Int) async {
        guard let client else { return }
        actionError = nil
        do {
            try await client.acceptDocumentVersion(id: id, version: version)
            await loadDetail(id: id)
            await reload()
        } catch {
            actionError = Self.errorMessage(from: error, fallback: "Could not accept the version.")
            handleUnauthorizedIfNeeded(error)
        }
    }

    func delete(id: String) async {
        guard let client else { return }
        actionError = nil
        do {
            try await client.deleteDocument(id: id)
            documents.removeAll { $0.id == id }
        } catch {
            actionError = Self.errorMessage(from: error, fallback: "Could not delete the document.")
            handleUnauthorizedIfNeeded(error)
        }
    }

    /// Hands a `TaskbotError.unauthorized` to the session; every other error is shown as-is.
    func handleUnauthorizedIfNeeded(_ error: Error) {
        if case TaskbotError.unauthorized = error {
            onUnauthorized?()
        }
    }

    static func errorMessage(from error: Error, fallback: String) -> String {
        guard let error = error as? TaskbotError else { return fallback }
        switch error {
        case .conflict(let message), .server(_, let message), .decoding(let message), .transport(let message):
            return message.isEmpty ? fallback : message
        case .unauthorized:
            return "Session expired. Sign in again."
        case .notFound:
            return fallback
        }
    }
}
