import SwiftUI

enum OAToastTone: String, Sendable {
    case ok
    case bad
    case warn
    case info

    func color(in tokens: OAThemeTokens) -> Color {
        switch self {
        case .ok: return tokens.ok
        case .bad: return tokens.bad
        case .warn: return tokens.warn
        case .info: return tokens.accent
        }
    }
}

struct OAToastItem: Identifiable, Sendable {
    let id: UUID
    let message: String
    let tone: OAToastTone
    let actionLabel: String?
    let durationMs: Int
    let onAction: (@MainActor @Sendable () -> Void)?

    init(
        id: UUID = UUID(),
        message: String,
        tone: OAToastTone = .ok,
        actionLabel: String? = nil,
        durationMs: Int? = nil,
        onAction: (@MainActor @Sendable () -> Void)? = nil
    ) {
        self.id = id
        self.message = message
        self.tone = tone
        self.actionLabel = actionLabel
        self.durationMs = durationMs ?? (actionLabel != nil ? 5000 : 3200)
        self.onAction = onAction
    }
}

struct OAToastOverlay: View {
    @Environment(\.oaTokens) private var tokens

    let toasts: [OAToastItem]
    let maxVisible: Int
    let onAction: (UUID) -> Void

    init(
        toasts: [OAToastItem],
        maxVisible: Int = 3,
        onAction: @escaping (UUID) -> Void
    ) {
        self.toasts = toasts
        self.maxVisible = max(1, maxVisible)
        self.onAction = onAction
    }

    private var visibleToasts: [OAToastItem] {
        Array(toasts.suffix(maxVisible))
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 8) {
            ForEach(visibleToasts) { item in
                HStack(spacing: 10) {
                    Circle()
                        .fill(item.tone.color(in: tokens))
                        .frame(width: 8, height: 8)

                    Text(item.message)
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(tokens.fg)
                        .lineLimit(3)
                        .multilineTextAlignment(.leading)

                    Spacer(minLength: 4)

                    if let label = item.actionLabel, !label.isEmpty {
                        Button(label) {
                            onAction(item.id)
                        }
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(tokens.accent)
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("oa.toast.action")
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .frame(maxWidth: 380, alignment: .leading)
                .background(tokens.surface)
                .clipShape(RoundedRectangle(cornerRadius: tokens.radiusMd, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: tokens.radiusMd, style: .continuous)
                        .stroke(tokens.line, lineWidth: 1)
                )
                .oaShadow(tokens.shadowMd)
                .transition(.oaFadeUp)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("oa.toast.container")
        .animation(.oaFadeUp, value: visibleToasts.map(\.id))
    }
}
