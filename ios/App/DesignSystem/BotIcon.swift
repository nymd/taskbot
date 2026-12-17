import SwiftUI
import TaskbotKit

/// A plain line icon for a bot: a fixed table maps each `AvatarShape` to an SF Symbol.
struct BotIcon: View {
    let shape: AvatarShape
    var color: AvatarColor = .unknown
    var size: CGFloat = 28

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: size * 0.6))
            .foregroundStyle(tint)
            .frame(width: size, height: size)
    }

    private var symbol: String {
        switch shape {
        case .blob: return "circle.fill"
        case .pebble: return "circlehex"
        case .bean: return "capsule.portrait"
        case .egg: return "oval.portrait"
        case .squircle: return "square"
        case .tablet: return "ipad"
        case .capsule: return "capsule"
        case .cylinder: return "cylinder.split.1x2"
        case .hex: return "hexagon"
        case .gem: return "diamond"
        case .crystal: return "rhombus"
        case .wedge: return "triangle"
        case .shield: return "shield"
        case .dome: return "semicircle.fill"
        case .arch: return "rectangle.portrait"
        case .cloud: return "cloud.fill"
        case .teardrop: return "drop.fill"
        case .leaf: return "leaf.fill"
        case .square: return "square"
        case .sparkle: return "sparkles"
        case .clover: return "clover.fill"
        case .flower: return "camera.macro"
        case .heart: return "heart.fill"
        case .house: return "house.fill"
        case .star: return "star.fill"
        case .unknown: return "circle"
        }
    }

    private var tint: Color {
        switch color {
        case .black: return Theme.textPrimary
        case .brown: return Color(red: 0.55, green: 0.4, blue: 0.3)
        case .red: return Theme.danger
        case .orange: return Theme.areaColor(.personal)
        case .yellow: return Color(red: 0.9, green: 0.75, blue: 0.2)
        case .green: return Theme.ready
        case .cyan: return Color(red: 0.3, green: 0.75, blue: 0.8)
        case .blue: return Theme.areaColor(.work)
        case .violet: return Color(red: 0.6, green: 0.45, blue: 0.9)
        case .magenta: return Color(red: 0.85, green: 0.4, blue: 0.7)
        case .gray: return Theme.textSecondary
        case .unknown: return Theme.textTertiary
        }
    }
}

#Preview {
    BotIcon(shape: .hex, color: .blue, size: 32)
        .padding()
        .background(Theme.background)
}
