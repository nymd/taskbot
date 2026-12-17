import SwiftUI

/// Renders a document body line by line: ATX headings, `-`/`*`/`1.` list items, fenced code
/// blocks and paragraphs. Inline markup (`**bold**`, `_italic_`, `` `code` ``, `[text](url)`)
/// goes through `AttributedString(markdown:)`.
struct DocumentsBodyView: View {
    let text: String

    private struct Block: Identifiable {
        let id: Int
        let text: String
        let kind: Kind

        enum Kind {
            case heading(Int)
            case listItem
            case numberedList(Int)
            case code
            case paragraph
        }
    }

    private var blocks: [Block] {
        var result: [Block] = []
        var code: [String] = []
        var paragraph: [String] = []
        var inCode = false

        func flushParagraph() {
            if !paragraph.isEmpty {
                result.append(Block(id: result.count, text: paragraph.joined(separator: "\n"), kind: .paragraph))
                paragraph = []
            }
        }
        func flushCode() {
            if !code.isEmpty {
                result.append(Block(id: result.count, text: code.joined(separator: "\n"), kind: .code))
                code = []
            }
        }

        for rawLine in text.components(separatedBy: "\n") {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("```") {
                if inCode {
                    flushCode()
                    inCode = false
                } else {
                    flushParagraph()
                    inCode = true
                }
                continue
            }
            if inCode {
                code.append(rawLine)
                continue
            }
            if line.isEmpty {
                flushParagraph()
                continue
            }
            if line.hasPrefix("#") {
                let hashes = line.prefix(while: { $0 == "#" }).count
                let rest = String(line.dropFirst(hashes)).trimmingCharacters(in: .whitespaces)
                // "#1 priority" and friends are text, not headings: a heading needs a space.
                if !rest.isEmpty, line.dropFirst(hashes).first == " " {
                    flushParagraph()
                    result.append(Block(id: result.count, text: rest, kind: .heading(min(hashes, 3))))
                } else {
                    paragraph.append(line)
                }
                continue
            }
            if line.hasPrefix("- ") || line.hasPrefix("* ") {
                flushParagraph()
                result.append(Block(id: result.count, text: String(line.dropFirst(2)), kind: .listItem))
                continue
            }
            if let match = line.firstMatch(of: /^(\d+)\. (.+)$/) {
                flushParagraph()
                result.append(Block(id: result.count, text: String(match.output.2), kind: .numberedList(Int(String(match.output.1)) ?? 0)))
                continue
            }
            paragraph.append(line)
        }
        flushParagraph()
        flushCode()
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s) {
            ForEach(blocks) { block in
                switch block.kind {
                case .heading(let level):
                    Text(block.text)
                        .font(level == 1 ? .title3.weight(.bold) : (level == 2 ? .headline : .subheadline.weight(.semibold)))
                        .foregroundStyle(Theme.textPrimary)
                case .listItem:
                    HStack(alignment: .top, spacing: Spacing.s) {
                        Text("•")
                            .foregroundStyle(Theme.textSecondary)
                        inlineText(block.text)
                    }
                case .numberedList(let number):
                    HStack(alignment: .top, spacing: Spacing.s) {
                        Text("\(number).")
                            .foregroundStyle(Theme.textSecondary)
                        inlineText(block.text)
                    }
                case .code:
                    Text(block.text)
                        .font(.system(.footnote, design: .monospaced))
                        .foregroundStyle(Theme.textPrimary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(Spacing.m)
                        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Radii.small))
                case .paragraph:
                    inlineText(block.text)
                }
            }
        }
    }

    private func inlineText(_ text: String) -> some View {
        Text(inlineAttributedString(text))
            .foregroundStyle(Theme.textPrimary)
            .textSelection(.enabled)
    }

    private func inlineAttributedString(_ text: String) -> AttributedString {
        if let attributed = try? AttributedString(
            markdown: text,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            return attributed
        }
        return AttributedString(text)
    }
}
