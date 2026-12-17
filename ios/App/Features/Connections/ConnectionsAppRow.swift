import SwiftUI
import TaskbotKit

/// An app's logo: the server's URL when there is one, otherwise the app's first letter. A logo that
/// fails to load falls back to the letter as well.
struct ConnectionsAppLogo: View {
    let name: String
    let logo: String?
    var size: CGFloat = 28

    var body: some View {
        Group {
            if let logo, !logo.isEmpty, let url = URL(string: logo) {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let image):
                        image
                            .resizable()
                            .scaledToFill()
                    case .empty, .failure:
                        letter
                    @unknown default:
                        letter
                    }
                }
            } else {
                letter
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: 7))
        .overlay(
            RoundedRectangle(cornerRadius: 7)
                .stroke(Theme.border, lineWidth: 1)
        )
        .accessibilityHidden(true)
    }

    private var letter: some View {
        ZStack {
            Theme.elevated
            Text(String(name.prefix(1)).uppercased())
                .font(.system(size: size * 0.45, weight: .semibold))
                .foregroundStyle(Theme.textSecondary)
        }
    }
}

/// One connected account: its label, the provider identity, an "Expired" badge and its actions.
struct ConnectionsAccountRow: View {
    let account: ConnectionsAccount
    let onRename: () -> Void
    let onDisconnect: () -> Void

    var body: some View {
        HStack(spacing: Spacing.s) {
            VStack(alignment: .leading, spacing: 2) {
                Text(account.label)
                    .font(.subheadline)
                    .foregroundStyle(Theme.textPrimary)
                if let displayName = account.displayName, !displayName.isEmpty {
                    Text(displayName)
                        .font(.caption)
                        .foregroundStyle(Theme.textSecondary)
                }
            }
            Spacer()
            if account.isExpired {
                StatusPill(text: "Expired", tone: .urgent)
            }
            Menu {
                Button(action: onRename) {
                    Label("Rename", systemImage: "pencil")
                }
                Button(role: .destructive, action: onDisconnect) {
                    Label("Disconnect", systemImage: "power")
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Actions for \(account.label)")
        }
        .padding(.vertical, Spacing.xs)
    }
}

/// One connected app with its accounts, and the action that disconnects the whole app.
struct ConnectionsAppRow: View {
    let app: ConnectionsApp
    let onRenameAccount: (ConnectionsAccount) -> Void
    let onDisconnectAccount: (ConnectionsAccount) -> Void
    let onDisconnectApp: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            HStack(spacing: Spacing.m) {
                ConnectionsAppLogo(name: app.name, logo: app.logo)
                VStack(alignment: .leading, spacing: 2) {
                    Text(app.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.textPrimary)
                    if let description = app.description, !description.isEmpty {
                        Text(description)
                            .font(.caption)
                            .foregroundStyle(Theme.textSecondary)
                    }
                }
                Spacer()
                Menu {
                    Button(role: .destructive, action: onDisconnectApp) {
                        Label("Disconnect app", systemImage: "power")
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.subheadline)
                        .foregroundStyle(Theme.textSecondary)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Actions for \(app.name)")
            }
            if app.accounts.isEmpty {
                StatusPill(text: "Connected")
            } else {
                ForEach(app.accounts, id: \.id) { account in
                    ConnectionsAccountRow(
                        account: account,
                        onRename: { onRenameAccount(account) },
                        onDisconnect: { onDisconnectAccount(account) }
                    )
                }
            }
        }
        .padding(.vertical, Spacing.xs)
    }
}

#Preview("ConnectionsAppRow") {
    let app = ConnectionsApp(
        slug: "gmail",
        name: "Gmail",
        logo: nil,
        description: "Email and calendar",
        accounts: [
            ConnectionsAccount(id: "ca_1", toolkit: "gmail", alias: "work", status: .active, displayName: "me@example.com"),
            ConnectionsAccount(id: "ca_2", toolkit: "gmail", alias: nil, status: .expired),
        ]
    )
    return VStack {
        ConnectionsAppRow(app: app, onRenameAccount: { _ in }, onDisconnectAccount: { _ in }, onDisconnectApp: {})
    }
    .padding()
    .background(Theme.background)
}
