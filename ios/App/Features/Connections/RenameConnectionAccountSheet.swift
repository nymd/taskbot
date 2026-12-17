import SwiftUI
import TaskbotKit

/// Renames one account. The label is lowercased and trimmed as it is typed; the server rejects a
/// label that does not match `^[a-z0-9][a-z0-9_-]{0,31}$` with 400 and one another live account of
/// the same app already uses with 409, and both messages are shown here. A label cannot be cleared.
struct RenameConnectionAccountSheet: View {
    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss

    let model: ConnectionsModel
    let slug: String
    let account: ConnectionsAccount
    let onRenamed: () -> Void

    @State private var alias: String
    @State private var isSaving = false
    @State private var error: String?

    init(model: ConnectionsModel, slug: String, account: ConnectionsAccount, onRenamed: @escaping () -> Void) {
        self.model = model
        self.slug = slug
        self.account = account
        self.onRenamed = onRenamed
        _alias = State(initialValue: account.alias ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Label", text: $alias)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onChange(of: alias) { _, value in
                            let normalized = ConnectionsModel.normalizedAlias(value)
                            if normalized != value {
                                alias = normalized
                            }
                            if alias.count > 32 {
                                alias = String(alias.prefix(32))
                            }
                        }
                } footer: {
                    Text("Lowercase letters, digits, - and _, up to 32 characters. It cannot be cleared.")
                }
                if let error {
                    Section {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                    }
                }
            }
            .navigationTitle("Rename account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        save()
                    }
                    .disabled(!canSave)
                }
            }
        }
        .onAppear {
            if case .signedIn(let client) = session.state {
                model.setClient(client)
            }
        }
    }

    private var canSave: Bool {
        !isSaving && ConnectionsModel.isValidAlias(alias) && alias != (account.alias ?? "")
    }

    private func save() {
        isSaving = true
        Task {
            do {
                _ = try await model.renameAccount(slug: slug, accountID: account.id, alias: alias)
                error = nil
                onRenamed()
                dismiss()
            } catch {
                self.error = ConnectionsModel.errorMessage(from: error, fallback: "Could not rename the account.")
                model.handleUnauthorizedIfNeeded(error)
            }
            isSaving = false
        }
    }
}

#Preview("RenameConnectionAccountSheet") {
    let account = ConnectionsAccount(id: "ca_1", toolkit: "gmail", alias: "work", status: .active)
    return RenameConnectionAccountSheet(model: ConnectionsModel(), slug: "gmail", account: account, onRenamed: {})
        .environment(AppSession())
}
