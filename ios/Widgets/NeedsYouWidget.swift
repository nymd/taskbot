import WidgetKit
import SwiftUI
import TaskbotKit

enum NeedsYouState: Sendable {
    case notPaired
    case failed
    case data(NeedsSummary)
}

struct NeedsYouEntry: TimelineEntry {
    let date: Date
    let state: NeedsYouState
}

struct NeedsYouProvider: TimelineProvider {
    private var sample: NeedsSummary {
        NeedsSummary(items: [NeedsYouSample.item(title: "Review deploy approval")])
    }

    func placeholder(in context: Context) -> NeedsYouEntry {
        NeedsYouEntry(date: Date(), state: .data(sample))
    }

    func getSnapshot(in context: Context, completion: @escaping @Sendable (NeedsYouEntry) -> Void) {
        completion(NeedsYouEntry(date: Date(), state: .data(sample)))
    }

    func getTimeline(in context: Context, completion: @escaping @Sendable (Timeline<NeedsYouEntry>) -> Void) {
        let refreshDate = Date().addingTimeInterval(15 * 60)
        Task {
            guard let client = SessionKeychain.client() else {
                completion(Timeline(entries: [NeedsYouEntry(date: Date(), state: .notPaired)], policy: .after(refreshDate)))
                return
            }
            let state: NeedsYouState
            do {
                let items = try await client.inbox()
                state = .data(NeedsSummary(items: items))
            } catch TaskbotError.unauthorized {
                state = .notPaired
            } catch {
                state = .failed
            }
            completion(Timeline(entries: [NeedsYouEntry(date: Date(), state: state)], policy: .after(refreshDate)))
        }
    }
}

private enum NeedsYouSample {
    static func item(title: String) -> InboxItem {
        InboxItem(
            id: "widget-sample",
            botId: nil,
            kind: .decision,
            priority: .urgent,
            title: title,
            body: "",
            recommendation: "",
            source: "",
            dedupeKey: "widget-sample",
            dueAt: nil,
            status: .open,
            snoozedUntil: nil,
            area: nil,
            createdAt: 0,
            updatedAt: 0
        )
    }
}

private struct NotPairedView: View {
    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: "app.badge")
                .font(.title2)
            Text("Open Taskbot to pair")
                .font(.caption)
                .multilineTextAlignment(.center)
        }
    }
}

private struct FailedView: View {
    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .font(.title2)
            Text("Can't reach Taskbot")
                .font(.caption)
                .multilineTextAlignment(.center)
        }
    }
}

private struct DataWidgetView: View {
    let summary: NeedsSummary

    var body: some View {
        if summary.count == 0 {
            Text("Nothing needs you")
                .font(.caption)
                .multilineTextAlignment(.center)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                Text("\(summary.count)")
                    .font(.system(size: 36, weight: .bold, design: .rounded))
                    .lineLimit(1)
                if let title = summary.topTitle {
                    Text(title)
                        .font(.caption)
                        .lineLimit(2)
                        .privacySensitive()
                }
            }
        }
    }
}

struct NeedsYouWidget: Widget {
    let kind = "NeedsYou"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: NeedsYouProvider()) { entry in
            WidgetContent(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("Needs you")
        .description("What needs your attention.")
        .supportedFamilies([
            .systemSmall, .systemMedium, .accessoryRectangular, .accessoryCircular,
        ])
    }
}

private struct WidgetContent: View {
    let entry: NeedsYouEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        Group {
            switch entry.state {
            case .notPaired:
                if family == .accessoryCircular {
                    Image(systemName: "app.badge")
                } else if family == .accessoryRectangular {
                    Label("Open Taskbot to pair", systemImage: "app.badge")
                } else {
                    NotPairedView()
                }
            case .failed:
                if family == .accessoryCircular {
                    Image(systemName: "exclamationmark.triangle")
                } else if family == .accessoryRectangular {
                    Label("Can't reach Taskbot", systemImage: "exclamationmark.triangle")
                } else {
                    FailedView()
                }
            case let .data(summary):
                if family == .accessoryCircular {
                    Text("\(summary.count)")
                        .font(.system(size: 24, weight: .semibold))
                        .minimumScaleFactor(0.5)
                } else if family == .systemSmall {
                    SmallView(summary: summary)
                } else if family == .accessoryRectangular {
                    RectangularView(summary: summary)
                } else {
                    DataWidgetView(summary: summary)
                }
            }
        }
    }
}

private struct RectangularView: View {
    let summary: NeedsSummary

    var body: some View {
        if summary.count == 0 {
            Text("Nothing needs you")
                .font(.caption)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        } else {
            HStack(spacing: 6) {
                Text("\(summary.count)")
                    .font(.headline)
                    .lineLimit(1)
                if let title = summary.topTitle {
                    Text(title)
                        .font(.caption)
                        .lineLimit(1)
                        .privacySensitive()
                }
            }
        }
    }
}

private struct SmallView: View {
    let summary: NeedsSummary

    var body: some View {
        if summary.count == 0 {
            Text("Nothing needs you")
                .font(.caption)
                .multilineTextAlignment(.center)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                Text("\(summary.count)")
                    .font(.system(size: 52, weight: .bold, design: .rounded))
                    .lineLimit(1)
                if let title = summary.topTitle {
                    Text(title)
                        .font(.subheadline)
                        .lineLimit(2)
                        .minimumScaleFactor(0.8)
                        .privacySensitive()
                }
            }
        }
    }
}
