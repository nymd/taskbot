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
    private(set) var isDetailLoading = false
    private(set) var hasLoaded = false
    var loadError: String?
    var detailError: String?
    var actionError: String?

    /// Called with a `TaskbotError.unauthorized` so the session can sign out.
    var onUnauthorized: (@MainActor () -> Void)?

    private var client: TaskbotClient?

    /// Bumped on every detail load so a late reply for a superseded document is dropped.
    private var detailGeneration = 0

    func setClient(_ client: TaskbotClient?) {
        self.client = client
    }

    // MARK: - loading

    func reload() async {
        guard let client else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            let result = try await client.documents()
            if Task.isCancelled { return }
            documents = result
            hasLoaded = true
            loadError = nil
        } catch {
            if Task.isCancelled { return }
            loadError = Self.errorMessage(from: error, fallback: "Could not load documents.")
            handleUnauthorizedIfNeeded(error)
        }
    }

    /// Loads one document's detail. The screen only shows it while `detail.item.id` matches its
    /// own id; a failed refresh keeps the already loaded detail instead of blanking it.
    func loadDetail(id: String) async {
        guard let client else { return }
        detailGeneration += 1
        let generation = detailGeneration
        if detail?.item.id != id {
            selectedVersion = nil
        }
        isDetailLoading = true
        defer {
            if generation == detailGeneration { isDetailLoading = false }
        }
        do {
            let response = try await client.document(id: id)
            guard generation == detailGeneration, !Task.isCancelled else { return }
            detail = response
            if let selectedVersion, response.versions.contains(where: { $0.version == selectedVersion }) {
                // keep the user's choice
            } else {
                selectedVersion = response.versions.first?.version
            }
            detailError = nil
        } catch {
            guard generation == detailGeneration, !Task.isCancelled else { return }
            detailError = Self.errorMessage(from: error, fallback: "Could not load the document.")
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

    /// Deletes the whole document; returns the error to show, or nil when it succeeded.
    func delete(id: String) async -> String? {
        guard let client else { return "Not signed in." }
        do {
            try await client.deleteDocument(id: id)
            documents.removeAll { $0.id == id }
            // Drop any in-flight or queued detail load for this document so a late reply
            // cannot repopulate the screen after it closed.
            detailGeneration += 1
            isDetailLoading = false
            if detail?.item.id == id {
                detail = nil
                selectedVersion = nil
            }
            return nil
        } catch {
            handleUnauthorizedIfNeeded(error)
            return Self.errorMessage(from: error, fallback: "Could not delete the document.")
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
