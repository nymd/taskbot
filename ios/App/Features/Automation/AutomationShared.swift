import Foundation
import SwiftUI

/// The Automation screen's shared pieces: a labelled row, a time picker that commits one
/// `HH:MM` and a 24-hour formatter built from calendar components (never a locale formatter).
enum AutomationShared {
    /// Weekday names indexed the way the server's `weeklyDay` is: 0 = Sunday.
    static let weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

    /// 24-hour `HH:MM` from calendar components.
    static func timeString(hour: Int, minute: Int) -> String {
        String(format: "%02d:%02d", hour, minute)
    }

    /// The hour and minute of a `HH:MM` string; nil when it is not a time the server accepts.
    static func components(of time: String) -> (hour: Int, minute: Int)? {
        let parts = time.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 2, let hour = Int(parts[0]), let minute = Int(parts[1]) else { return nil }
        guard (0...23).contains(hour), (0...59).contains(minute) else { return nil }
        return (hour, minute)
    }

    /// The IANA zone of this iPhone.
    static var deviceTimezone: String { TimeZone.current.identifier }

    /// The zone the server answers with when it has no saved row yet: a placeholder, not a
    /// choice, and the first save replaces it.
    static let placeholderTimezone = "UTC"

    /// The device's zone to send with the first save while the server still shows the
    /// placeholder; nil once a real zone is saved, so it is never overwritten again.
    static func firstSaveTimezone(current: String) -> String? {
        current == placeholderTimezone ? deviceTimezone : nil
    }
}

/// A titled row: title, optional subtitle, and whatever control sits at the trailing edge.
struct AutomationRow<Control: View>: View {
    let title: String
    var subtitle: String?
    var enabled: Bool = true
    @ViewBuilder var control: Control

    var body: some View {
        HStack(alignment: .center, spacing: Spacing.m) {
            VStack(alignment: .leading, spacing: Spacing.xs) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.textPrimary)
                if let subtitle {
                    Text(subtitle)
                        .font(.footnote)
                        .foregroundStyle(Theme.textSecondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            control
        }
        .padding(.vertical, Spacing.xs)
        .opacity(enabled ? 1 : 0.4)
        .accessibilityElement(children: .contain)
    }
}

/// Two stacked lines of content between a `Section`'s header card and its rows.
struct AutomationFooterText: View {
    let text: String
    var tone: AutomationFooterTone = .secondary

    var body: some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(tone.color)
            .padding(.horizontal, Spacing.l)
            .padding(.top, Spacing.s)
    }
}

enum AutomationFooterTone {
    case secondary
    case danger
    case ready

    var color: Color {
        switch self {
        case .secondary: return Theme.textSecondary
        case .danger: return Theme.danger
        case .ready: return Theme.ready
        }
    }
}

/// A time picker bound to the loaded `HH:MM` string. It never writes back: the screen's
/// `Binding(get:set:)` turns a picked date into `HH:MM` and makes the call, and every other
/// control that writes follows the same rule.
struct AutomationTimeField: View {
    let title: String
    let time: String
    var enabled: Bool = true
    var onPick: (String) -> Void

    var body: some View {
        HStack {
            Text(title)
                .font(.subheadline)
                .foregroundStyle(Theme.textSecondary)
            Spacer()
            DatePicker("", selection: dateBinding, displayedComponents: .hourAndMinute)
                .labelsHidden()
                .datePickerStyle(.compact)
                .disabled(!enabled)
        }
    }

    private var dateBinding: Binding<Date> {
        Binding(
            get: { date },
            set: { newValue in
                let parts = Calendar.current.dateComponents([.hour, .minute], from: newValue)
                onPick(AutomationShared.timeString(hour: parts.hour ?? 0, minute: parts.minute ?? 0))
            }
        )
    }

    private var date: Date {
        var components = DateComponents()
        if let parsed = AutomationShared.components(of: time) {
            components.hour = parsed.hour
            components.minute = parsed.minute
        } else {
            components.hour = 0
            components.minute = 0
        }
        return Calendar.current.date(from: components) ?? Date()
    }
}

/// A numeric row that keeps the typed text and hands a valid integer to its screen.
/// Empty or non-numeric text never leaves the screen, so a 0 cap is never sent by accident.
/// While the field is focused a Done button saves the value and puts the number pad away.
struct AutomationNumberField: View {
    let title: String
    let placeholder: String
    @Binding var text: String
    var enabled: Bool = true
    var initialValue: Int?
    var onSubmit: (Int) -> Void

    @FocusState private var isFocused: Bool

    var body: some View {
        HStack {
            Text(title)
                .font(.subheadline)
                .foregroundStyle(Theme.textSecondary)
            Spacer()
            TextField(placeholder, text: $text)
                .keyboardType(.numberPad)
                .multilineTextAlignment(.trailing)
                .frame(width: 90)
                .disabled(!enabled)
                .focused($isFocused)
                .submitLabel(.done)
                .onSubmit {
                    commit()
                }
            Button("Save") {
                commit()
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(Theme.link)
            .buttonStyle(.borderless)
            .disabled(!isValid || !enabled)
            if isFocused {
                Button("Done") {
                    isFocused = false
                    commit()
                }
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.link)
                .buttonStyle(.borderless)
            }
        }
    }

    private var isValid: Bool {
        parsedValue != nil
    }

    private var parsedValue: Int? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard let value = Int(trimmed) else { return nil }
        return value
    }

    private func commit(_ value: String? = nil) {
        guard enabled else { return }
        guard let parsed = parsedValue else { return }
        if parsed == initialValue { return }
        onSubmit(parsed)
    }
}

/// The "Use this iPhone's timezone" button the timezone rows share. The timezone is sent only on
/// a tap, never while loading.
struct AutomationTimezoneButton: View {
    var enabled: Bool = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text("Use this iPhone's timezone")
                .font(.footnote.weight(.medium))
                .foregroundStyle(Theme.link)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.4)
    }
}
