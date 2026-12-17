import SwiftUI
import TaskbotKit

/// The standing permission rules, read-only: the server refuses changes from a phone on purpose.
struct PermissionsView: View {
    @Environment(AppSession.self) private var session
    let model: AutomationModel

    var body: some View {
        List {
            switch model.permissionsState {
            case .loading:
                Text("Loading…")
                    .foregroundStyle(Theme.textSecondary)
            case .failed(let message):
                AutomationFooterText(text: message, tone: .danger)
            case .loaded(let rules):
                if rules.isEmpty {
                    EmptyStateView(
                        symbol: "lock",
                        title: "No standing permissions yet.",
                        message: "Change permissions on the web."
                    )
                } else {
                    Section {
                        ForEach(rules, id: \.id) { rule in
                            AutomationPermissionRow(rule: rule)
                        }
                    } footer: {
                        Text("Change permissions on the web.")
                            .font(.footnote)
                            .foregroundStyle(Theme.textSecondary)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Permissions")
        .refreshable {
            await model.reload()
        }
        .onAppear {
            model.onUnauthorized = { session.handleUnauthorized() }
            model.clearActionError(for: .permissions)
        }
    }
}

/// One rule: the tool, the account and recipient it applies to, and its mode.
struct AutomationPermissionRow: View {
    let rule: AutomationPermissionRule

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.xs) {
            Text(rule.slug)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.textPrimary)
            Text(detail)
                .font(.footnote)
                .foregroundStyle(Theme.textSecondary)
        }
        .padding(.vertical, Spacing.xs)
    }

    private var detail: String {
        var parts = ["\(rule.account) → \(rule.recipient)", modeLabel]
        if rule.unattended {
            parts.append("also when working on its own")
        }
        return parts.joined(separator: " · ")
    }

    private var modeLabel: String {
        switch rule.mode {
        case .alwaysAllow: return "Always allow"
        case .needsApproval: return "Ask first"
        case .blocked: return "Blocked"
        case .unknown: return "Unknown"
        }
    }
}

#Preview {
    NavigationStack {
        PermissionsView(model: AutomationModel())
    }
    .environment(AppSession())
}
