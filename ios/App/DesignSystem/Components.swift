import SwiftUI
import GrokbotKit

/// A soft card container: surface colour, hairline border, medium corner radius.
struct Card<Content: View>: View {
    var padding: CGFloat = Spacing.l
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            content
        }
        .padding(padding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Radii.medium))
        .overlay(
            RoundedRectangle(cornerRadius: Radii.medium)
                .stroke(Theme.border, lineWidth: 1)
        )
    }
}

/// A small capsule with a coloured dot naming an area.
struct AreaTag: View {
    let area: Area?

    var body: some View {
        HStack(spacing: Spacing.xs + 2) {
            Circle()
                .fill(area.map(Theme.areaColor) ?? Theme.textTertiary)
                .frame(width: 6, height: 6)
            Text(label)
                .font(.caption)
                .foregroundStyle(Theme.textSecondary)
        }
        .padding(.horizontal, Spacing.s)
        .padding(.vertical, Spacing.xs + 2)
        .background(Theme.elevated, in: Capsule())
        .overlay(Capsule().stroke(Theme.border, lineWidth: 1))
    }

    private var label: String {
        switch area {
        case .some(.work): return "Work"
        case .some(.personal): return "Personal"
        default: return "No area"
        }
    }
}

/// A three-point leading bar coloured by area.
struct AreaStripeModifier: ViewModifier {
    let area: Area?

    func body(content: Content) -> some View {
        HStack(spacing: 0) {
            Rectangle()
                .fill(area.map(Theme.areaColor) ?? Theme.textTertiary)
                .frame(width: 3)
            content
        }
    }
}

extension View {
    func areaStripe(_ area: Area?) -> some View {
        modifier(AreaStripeModifier(area: area))
    }
}

/// A quiet status pill, e.g. "Urgent" or a kind label.
enum PillTone {
    case neutral, urgent, ready, danger, link

    var color: Color {
        switch self {
        case .neutral: return Theme.textSecondary
        case .urgent: return Theme.danger
        case .ready: return Theme.ready
        case .danger: return Theme.danger
        case .link: return Theme.link
        }
    }
}

struct StatusPill: View {
    let text: String
    var tone: PillTone = .neutral

    var body: some View {
        Text(text)
            .font(.caption)
            .fontWeight(.medium)
            .foregroundStyle(tone.color)
            .padding(.horizontal, Spacing.s)
            .padding(.vertical, Spacing.xs)
            .background(tone.color.opacity(0.12), in: Capsule())
    }
}

/// A full-width-capable primary button.
struct PrimaryButton: View {
    let title: String
    var enabled: Bool = true
    let action: () -> Void

    @State private var tapCount = 0

    var body: some View {
        Button(action: { tapCount += 1; action() }) {
            Text(title)
                .font(.body.weight(.semibold))
                .foregroundStyle(Theme.link)
                .frame(maxWidth: .infinity)
                .frame(minHeight: 44)
                .background(Theme.link.opacity(0.12), in: RoundedRectangle(cornerRadius: Radii.small))
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.4)
        .sensoryFeedback(.selection, trigger: tapCount)
    }
}

/// A full-width-capable secondary button.
struct SecondaryButton: View {
    let title: String
    var enabled: Bool = true
    var role: ButtonRole? = nil
    let action: () -> Void

    @State private var tapCount = 0

    var body: some View {
        Button(role: role, action: { tapCount += 1; action() }) {
            Text(title)
                .font(.body.weight(.medium))
                .foregroundStyle(Theme.textPrimary)
                .frame(maxWidth: .infinity)
                .frame(minHeight: 44)
                .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))
                .overlay(
                    RoundedRectangle(cornerRadius: Radii.small)
                        .stroke(Theme.border, lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.4)
        .sensoryFeedback(.selection, trigger: tapCount)
    }
}

/// A centred empty-state message with an SF Symbol.
struct EmptyStateView: View {
    let symbol: String
    let title: String
    var message: String?

    var body: some View {
        VStack(spacing: Spacing.m) {
            Image(systemName: symbol)
                .font(.system(size: 28))
                .foregroundStyle(Theme.textTertiary)
            Text(title)
                .font(.headline)
                .foregroundStyle(Theme.textPrimary)
            if let message {
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(Theme.textSecondary)
                    .multilineTextAlignment(.center)
            }
        }
        .padding(Spacing.xl)
        .frame(maxWidth: .infinity)
    }
}

/// A quiet banner shown by the shell while the event stream is down.
struct OfflineBanner: View {
    var body: some View {
        HStack(spacing: Spacing.s) {
            Image(systemName: "wifi.slash")
                .font(.footnote)
            Text("Offline — reconnecting")
                .font(.footnote)
            Spacer()
        }
        .padding(.horizontal, Spacing.l)
        .padding(.vertical, Spacing.s)
        .frame(maxWidth: .infinity)
        .background(Theme.surface)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(Theme.border)
                .frame(height: 1)
        }
    }
}

/// A section header like "Important · 5".
struct SectionHeader: View {
    let title: String
    var count: Int?

    var body: some View {
        HStack(spacing: Spacing.s) {
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.textSecondary)
            if let count {
                Text("· \(count)")
                    .font(.subheadline)
                    .foregroundStyle(Theme.textTertiary)
            }
            Spacer()
        }
        .padding(.horizontal, Spacing.l)
        .padding(.top, Spacing.l)
        .padding(.bottom, Spacing.xs)
    }
}

#Preview("Card") {
    Card {
        Text("Preview card")
            .foregroundStyle(Theme.textPrimary)
        Text("Stub content, no network.")
            .font(.footnote)
            .foregroundStyle(Theme.textSecondary)
    }
    .padding()
    .background(Theme.background)
}

#Preview("AreaTag") {
    AreaTag(area: .work)
        .padding()
        .background(Theme.background)
}

#Preview("StatusPill") {
    StatusPill(text: "Urgent", tone: .urgent)
        .padding()
        .background(Theme.background)
}

#Preview("EmptyStateView") {
    EmptyStateView(symbol: "star", title: "Nothing needs you", message: "Stub preview, no network.")
        .background(Theme.background)
}

#Preview("OfflineBanner") {
    OfflineBanner()
}

#Preview("SectionHeader") {
    SectionHeader(title: "Important", count: 5)
        .background(Theme.background)
}
