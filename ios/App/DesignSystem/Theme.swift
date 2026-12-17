import SwiftUI
import UIKit
import TaskbotKit

/// The app's palette: dark-first surfaces, soft borders, quiet text. All colours adapt to light mode.
enum Theme {
    static let background = Color(uiColor: UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0x14 / 255, green: 0x14 / 255, blue: 0x14 / 255, alpha: 1)
            : UIColor.white
    })
    static let surface = Color(uiColor: UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0x1E / 255, green: 0x1E / 255, blue: 0x1E / 255, alpha: 1)
            : UIColor(red: 0xF5 / 255, green: 0xF5 / 255, blue: 0xF5 / 255, alpha: 1)
    })
    static let elevated = Color(uiColor: UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0x27 / 255, green: 0x27 / 255, blue: 0x27 / 255, alpha: 1)
            : UIColor.white
    })
    static let border = Color(uiColor: UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor.white.withAlphaComponent(0.078)
            : UIColor(red: 0x1C / 255, green: 0x1C / 255, blue: 0x1C / 255, alpha: 0.078)
    })
    static let textPrimary = Color(uiColor: UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0xEC / 255, green: 0xEC / 255, blue: 0xEC / 255, alpha: 1)
            : UIColor(red: 0x1C / 255, green: 0x1C / 255, blue: 0x1C / 255, alpha: 1)
    })
    static let textSecondary = Color(uiColor: UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0x9B / 255, green: 0x9B / 255, blue: 0x9B / 255, alpha: 1)
            : UIColor(red: 0x1C / 255, green: 0x1C / 255, blue: 0x1C / 255, alpha: 0.68)
    })
    static let textTertiary = Color(uiColor: UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0x6E / 255, green: 0x6E / 255, blue: 0x6E / 255, alpha: 1)
            : UIColor(red: 0x1C / 255, green: 0x1C / 255, blue: 0x1C / 255, alpha: 0.56)
    })
    static let ready = Color(uiColor: UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0x3D / 255, green: 0xD6 / 255, blue: 0x8C / 255, alpha: 1)
            : UIColor(red: 0x10 / 255, green: 0xAB / 255, blue: 0x61 / 255, alpha: 1)
    })
    static let danger = Color(uiColor: UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0xFB / 255, green: 0x2B / 255, blue: 0x3E / 255, alpha: 1)
            : UIColor(red: 0xE7 / 255, green: 0x2E / 255, blue: 0x3B / 255, alpha: 1)
    })
    static let link = Color(uiColor: UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0x4C / 255, green: 0x9B / 255, blue: 0xFF / 255, alpha: 1)
            : UIColor(red: 0x1F / 255, green: 0x5F / 255, blue: 0xCC / 255, alpha: 1)
    })

    static func areaColor(_ area: Area) -> Color {
        switch area {
        case .work:
            return Color(uiColor: UIColor { trait in
                trait.userInterfaceStyle == .dark
                    ? UIColor(red: 0x4C / 255, green: 0x9B / 255, blue: 0xFF / 255, alpha: 1)
                    : UIColor(red: 0x1E / 255, green: 0x86 / 255, blue: 0xFC / 255, alpha: 1)
            })
        case .personal:
            return Color(uiColor: UIColor { trait in
                trait.userInterfaceStyle == .dark
                    ? UIColor(red: 0xF0 / 255, green: 0xA7 / 255, blue: 0x3C / 255, alpha: 1)
                    : UIColor(red: 0xD9 / 255, green: 0x77 / 255, blue: 0x06 / 255, alpha: 1)
            })
        case .unknown:
            return textTertiary
        }
    }
}

/// The spacing and corner-radius scales.
enum Spacing {
    static let xs: CGFloat = 4
    static let s: CGFloat = 8
    static let m: CGFloat = 12
    static let l: CGFloat = 16
    static let xl: CGFloat = 24
}

enum Radii {
    static let small: CGFloat = 10
    static let medium: CGFloat = 14
    static let large: CGFloat = 20
}

/// A hairline border colour for cards and rows.
extension View {
    func hairlineBorder() -> some View {
        overlay(
            RoundedRectangle(cornerRadius: Radii.medium)
                .stroke(Theme.border, lineWidth: 1)
        )
    }
}
