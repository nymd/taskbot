import SwiftUI
import TaskbotKit

/// What an account action acts on: the account together with the app it belongs to.
private struct ConnectionsAccountTarget: Identifiable {
    let slug: String
    let appName: String
    let account: ConnectionsAccount

    var id: String { "\(slug)/\(account.id)" }
}

/// The Connections screen: the connected apps with their accounts, and the read-only tool
/// policies. The More tab owns the NavigationStack, so no stack is added here.
struct ConnectionsRootView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = ConnectionsModel()
    @State private var accountTarget: ConnectionsAccountTarget?
    @State private var appTarget: ConnectionsApp?
    @State private var renameTarget: ConnectionsAccountTarget?
    @State private var actionError: String?

    var body: some View {
        listContent
            .navigationTitle("Connections")
            .confirmationDialog(
                "Disconnect this account?",
                isPresented: accountDialogBinding,
                titleVisibility: .visible
            ) {
                Button("Disconnect", role: .destructive) {
                    if let target = accountTarget {
                        accountTarget = nil
                        disconnect(target)
                    }
                }
                Button("Cancel", role: .cancel) {
                    accountTarget = nil
                }
            } message: {
                if let target = accountTarget {
                    Text("\(target.appName) · \(target.account.label)")
                }
            }
            .confirmationDialog(
                "Disconnect \(appTarget?.name ?? "this app")?",
                isPresented: appDialogBinding,
                titleVisibility: .visible
            ) {
                Button("Disconnect", role: .destructive) {
                    if let app = appTarget {
                        appTarget = nil
                        disconnect(app)
                    }
                }
                Button("Cancel", role: .cancel) {
                    appTarget = nil
                }
            } message: {
                Text("Every account of this app is disconnected.")
            }
            .sheet(item: $renameTarget) { target in
                RenameConnectionAccountSheet(model: model, slug: target.slug, account: target.account) {
                    actionError = nil
                }
            }
            .task {
                model.onUnauthorized = { session.handleUnauthorized() }
                await connect()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active {
                    Task { await connect() }
                }
            }
            .task(id: session.isSignedIn) {
                await listenToEvents()
            }
    }

    // MARK: - content

    @ViewBuilder
    private var listContent: some View {
        VStack(spacing: 0) {
            if let error = actionError ?? model.loadError {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Spacing.l)
                    .padding(.vertical, Spacing.s)
            }
            if !model.hasLoaded && model.loadError == nil {
                ProgressView("Loading…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if model.isLoading && model.apps.isEmpty && model.policies.isEmpty {
                ProgressView("Loading…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if model.loadError != nil && model.apps.isEmpty && model.policies.isEmpty {
                failedState
            } else if model.apps.isEmpty && model.policies.isEmpty {
                emptyState
            } else {
                list
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.background)
    }

    /// The first load failed and there is nothing to show: the error is in the banner above, so
    /// this only offers a Retry and pull to refresh.
    private var failedState: some View {
        ScrollView {
            VStack(spacing: Spacing.m) {
                EmptyStateView(
                    symbol: "exclamationmark.triangle",
                    title: "Could not load connections.",
                    message: nil
                )
                retryButton
            }
            .frame(maxWidth: .infinity)
        }
        .refreshable {
            await connect()
        }
    }

    private var emptyState: some View {
        ScrollView {
            VStack(spacing: Spacing.m) {
                EmptyStateView(
                    symbol: "person.2",
                    title: "No apps connected yet.",
                    message: "Connect apps on the web."
                )
                retryButton
            }
            .frame(maxWidth: .infinity)
        }
        .refreshable {
            await connect()
        }
    }

    private var retryButton: some View {
        SecondaryButton(title: "Retry") {
            Task { await connect() }
        }
        .padding(.horizontal, Spacing.xl)
    }

    private var list: some View {
        List {
            Section {
                if model.apps.isEmpty {
                    Text("No apps connected yet.")
                        .font(.subheadline)
                        .foregroundStyle(Theme.textSecondary)
                } else {
                    ForEach(model.apps, id: \.slug) { app in
                        ConnectionsAppRow(
                            app: app,
                            onRenameAccount: { account in rename(app, account) },
                            onDisconnectAccount: { account in disconnect(app, account) },
                            onDisconnectApp: { confirm(app) }
                        )
                    }
                }
            } header: {
                SectionHeader(title: "Connected apps", count: model.apps.isEmpty ? nil : model.apps.count)
            } footer: {
                Text("Connect apps on the web.")
                    .font(.footnote)
                    .foregroundStyle(Theme.textTertiary)
            }

            Section {
                if model.policies.isEmpty {
                    Text("Nothing here yet. When you choose “Always allow” on an approval, it shows up here.")
                        .font(.subheadline)
                        .foregroundStyle(Theme.textSecondary)
                } else {
                    ForEach(model.policies, id: \.tool) { policy in
                        policyRow(policy)
                    }
                }
            } header: {
                SectionHeader(title: "Always allowed tools", count: model.policies.isEmpty ? nil : model.policies.count)
            } footer: {
                Text("Read-only. Change these on the web.")
                    .font(.footnote)
                    .foregroundStyle(Theme.textTertiary)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .refreshable {
            await connect()
        }
    }

    /// One read-only tool policy: what it allows, and the key it is stored under.
    private func policyRow(_ policy: ConnectionsPolicy) -> some View {
        HStack(spacing: Spacing.s) {
            VStack(alignment: .leading, spacing: 2) {
                Text(ConnectionsModel.policyTitle(policy))
                    .font(.subheadline)
                    .foregroundStyle(Theme.textPrimary)
                Text(policy.tool)
                    .font(.caption.monospaced())
                    .foregroundStyle(Theme.textTertiary)
            }
            Spacer()
            StatusPill(text: ConnectionsModel.policyModeLabel(policy.mode), tone: policyTone(policy.mode))
        }
        .padding(.vertical, Spacing.xs)
    }

    private func policyTone(_ mode: ConnectionsPolicyMode) -> PillTone {
        switch mode {
        case .alwaysAllow: return .ready
        case .blocked: return .danger
        case .unknown: return .neutral
        }
    }

    // MARK: - dialogs

    private var accountDialogBinding: Binding<Bool> {
        Binding(get: { accountTarget != nil }, set: { if !$0 { accountTarget = nil } })
    }

    private var appDialogBinding: Binding<Bool> {
        Binding(get: { appTarget != nil }, set: { if !$0 { appTarget = nil } })
    }

    // MARK: - actions

    private func connect() async {
        actionError = nil
        guard case .signedIn(let client) = session.state else { return }
        model.setClient(client)
        await model.reload()
    }

    /// Refreshes when the server reports a connection change, however it happened.
    private func listenToEvents() async {
        guard case .signedIn = session.state else { return }
        for await event in session.events() {
            if case .connections = event {
                await connect()
            }
        }
    }

    private func rename(_ app: ConnectionsApp, _ account: ConnectionsAccount) {
        renameTarget = ConnectionsAccountTarget(slug: app.slug, appName: app.name, account: account)
    }

    private func disconnect(_ app: ConnectionsApp, _ account: ConnectionsAccount) {
        accountTarget = ConnectionsAccountTarget(slug: app.slug, appName: app.name, account: account)
    }

    private func confirm(_ app: ConnectionsApp) {
        appTarget = app
    }

    private func disconnect(_ target: ConnectionsAccountTarget) {
        Task {
            do {
                try await model.disconnectAccount(slug: target.slug, accountID: target.account.id)
                actionError = nil
            } catch {
                actionError = ConnectionsModel.errorMessage(from: error, fallback: "Could not disconnect the account.")
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }

    private func disconnect(_ app: ConnectionsApp) {
        Task {
            do {
                try await model.disconnectApp(slug: app.slug)
                actionError = nil
            } catch {
                actionError = ConnectionsModel.errorMessage(from: error, fallback: "Could not disconnect the app.")
                model.handleUnauthorizedIfNeeded(error)
            }
        }
    }
}

#Preview {
    NavigationStack {
        ConnectionsRootView()
    }
    .environment(AppSession())
}
