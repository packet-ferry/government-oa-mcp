import SwiftUI

enum OABadgeTone: Sendable {
    case neutral
    case accent
    case ok
    case warn
    case bad

    func foreground(in tokens: OAThemeTokens) -> Color {
        switch self {
        case .neutral: return tokens.fg2
        case .accent: return tokens.accent
        case .ok: return tokens.ok
        case .warn: return tokens.warn
        case .bad: return tokens.bad
        }
    }

    func background(in tokens: OAThemeTokens) -> Color {
        switch self {
        case .neutral: return tokens.surface2
        case .accent: return tokens.accentSoft
        case .ok: return tokens.okSoft
        case .warn: return tokens.warnSoft
        case .bad: return tokens.badSoft
        }
    }

    func dotColor(in tokens: OAThemeTokens) -> Color {
        switch self {
        case .neutral: return tokens.muted
        case .accent: return tokens.accent
        case .ok: return tokens.ok
        case .warn: return tokens.warn
        case .bad: return tokens.bad
        }
    }
}

struct OACard<Content: View>: View {
    @Environment(\.oaTokens) private var tokens

    let padding: CGFloat
    let cornerRadius: CGFloat
    let secondarySurface: Bool
    @ViewBuilder let content: () -> Content

    init(
        padding: CGFloat = 16,
        cornerRadius: CGFloat = 14,
        secondarySurface: Bool = false,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.padding = padding
        self.cornerRadius = cornerRadius
        self.secondarySurface = secondarySurface
        self.content = content
    }

    var body: some View {
        content()
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(secondarySurface ? tokens.surface2 : tokens.surface)
            .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .stroke(secondarySurface ? tokens.lineSubtle : tokens.line, lineWidth: 1)
            )
            .oaShadow(tokens.shadowSm)
    }
}

struct OABadge: View {
    @Environment(\.oaTokens) private var tokens

    let text: String
    let tone: OABadgeTone
    let isCompactTag: Bool

    init(_ text: String, tone: OABadgeTone = .neutral, isCompactTag: Bool = false) {
        self.text = text
        self.tone = tone
        self.isCompactTag = isCompactTag
    }

    var body: some View {
        Text(text)
            .font(.system(size: isCompactTag ? 11.5 : 12, weight: .semibold))
            .monospacedDigit()
            .foregroundStyle(tone.foreground(in: tokens))
            .padding(.horizontal, isCompactTag ? 7 : 9)
            .padding(.vertical, isCompactTag ? 2 : 3.5)
            .background(tone.background(in: tokens))
            .clipShape(RoundedRectangle(cornerRadius: isCompactTag ? 6 : 999, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: isCompactTag ? 6 : 999, style: .continuous)
                    .stroke(tone == .neutral ? tokens.line : .clear, lineWidth: 1)
            )
    }
}

struct OASegmentedOption<Value: Hashable>: Identifiable {
    let value: Value
    let label: String
    let count: Int?
    let countTone: OABadgeTone
    let accessibilityId: String?

    var id: Value { value }

    init(
        value: Value,
        label: String,
        count: Int? = nil,
        countTone: OABadgeTone = .neutral,
        accessibilityId: String? = nil
    ) {
        self.value = value
        self.label = label
        self.count = count
        self.countTone = countTone
        self.accessibilityId = accessibilityId
    }
}

struct OASegmentedPicker<Value: Hashable>: View {
    @Environment(\.oaTokens) private var tokens

    let options: [OASegmentedOption<Value>]
    @Binding var selection: Value
    let compact: Bool

    init(
        options: [OASegmentedOption<Value>],
        selection: Binding<Value>,
        compact: Bool = false
    ) {
        self.options = options
        self._selection = selection
        self.compact = compact
    }

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options) { option in
                let isSelected = option.value == selection
                Button {
                    withAnimation(.oaInteractive) {
                        selection = option.value
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(option.label)
                            .font(.system(size: compact ? 12 : 13, weight: isSelected ? .semibold : .medium))
                            .lineLimit(1)
                        if let count = option.count {
                            Text("\(count)")
                                .font(.system(size: 11, weight: .semibold))
                                .monospacedDigit()
                                .foregroundStyle(option.countTone.foreground(in: tokens))
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(option.countTone.background(in: tokens))
                                .clipShape(Capsule())
                        }
                    }
                    .foregroundStyle(isSelected ? tokens.fg : tokens.muted)
                    .padding(.horizontal, compact ? 8 : 11)
                    .padding(.vertical, compact ? 5 : 6.5)
                    .background(isSelected ? tokens.surface : Color.clear)
                    .clipShape(RoundedRectangle(cornerRadius: compact ? 7 : 9, style: .continuous))
                    .shadow(
                        color: isSelected ? tokens.shadowSm.color : .clear,
                        radius: isSelected ? tokens.shadowSm.radius : 0,
                        x: 0,
                        y: isSelected ? tokens.shadowSm.y : 0
                    )
                }
                .buttonStyle(.plain)
                .modifier(OptionalAccessibilityIdentifier(id: option.accessibilityId))
            }
        }
        .padding(3)
        .background(tokens.surface2)
        .clipShape(RoundedRectangle(cornerRadius: compact ? 9 : 11, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: compact ? 9 : 11, style: .continuous)
                .stroke(tokens.line, lineWidth: 1)
        )
    }
}

struct OAStatusDot: View {
    @Environment(\.oaTokens) private var tokens

    let tone: OABadgeTone
    let size: CGFloat

    init(tone: OABadgeTone, size: CGFloat = 8) {
        self.tone = tone
        self.size = size
    }

    var body: some View {
        Circle()
            .fill(tone.dotColor(in: tokens))
            .frame(width: size, height: size)
            .padding(3)
            .background(tone.background(in: tokens))
            .clipShape(Circle())
    }
}

struct OAEmptyState: View {
    @Environment(\.oaTokens) private var tokens

    let title: String
    let message: String
    let systemImage: String?
    let actionLabel: String?
    let onAction: (() -> Void)?

    init(
        title: String,
        message: String,
        systemImage: String? = nil,
        actionLabel: String? = nil,
        onAction: (() -> Void)? = nil
    ) {
        self.title = title
        self.message = message
        self.systemImage = systemImage
        self.actionLabel = actionLabel
        self.onAction = onAction
    }

    var body: some View {
        VStack(spacing: 10) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.system(size: 28, weight: .medium))
                    .foregroundStyle(tokens.muted)
                    .padding(.bottom, 2)
            }
            Text(title)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(tokens.fg)
                .multilineTextAlignment(.center)
            Text(message)
                .font(OATypography.small)
                .foregroundStyle(tokens.muted)
                .multilineTextAlignment(.center)
            if let actionLabel, let onAction {
                Button(actionLabel, action: onAction)
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                    .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .padding(.horizontal, 18)
    }
}

struct OAPrimaryButtonStyle: ButtonStyle {
    @Environment(\.oaTokens) private var tokens
    @Environment(\.isEnabled) private var isEnabled

    let compact: Bool
    let fillWidth: Bool

    init(compact: Bool = false, fillWidth: Bool = false) {
        self.compact = compact
        self.fillWidth = fillWidth
    }

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: compact ? 13 : 14, weight: .semibold))
            .foregroundStyle(tokens.accentFg)
            .frame(maxWidth: fillWidth ? .infinity : nil)
            .padding(.horizontal, compact ? 12 : 16)
            .padding(.vertical, compact ? 7 : 10)
            .background(configuration.isPressed ? tokens.accentHover : tokens.accent)
            .clipShape(RoundedRectangle(cornerRadius: compact ? 7 : 9, style: .continuous))
            .opacity(isEnabled ? 1 : 0.45)
    }
}

struct OAGhostButtonStyle: ButtonStyle {
    @Environment(\.oaTokens) private var tokens
    @Environment(\.isEnabled) private var isEnabled

    let compact: Bool
    let fillWidth: Bool

    init(compact: Bool = false, fillWidth: Bool = false) {
        self.compact = compact
        self.fillWidth = fillWidth
    }

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: compact ? 12.5 : 14, weight: .medium))
            .foregroundStyle(tokens.fg)
            .frame(maxWidth: fillWidth ? .infinity : nil)
            .padding(.horizontal, compact ? 10 : 14)
            .padding(.vertical, compact ? 6 : 9)
            .background(configuration.isPressed ? tokens.hover : tokens.surface2)
            .clipShape(RoundedRectangle(cornerRadius: compact ? 7 : 9, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: compact ? 7 : 9, style: .continuous)
                    .stroke(tokens.line, lineWidth: 1)
            )
            .opacity(isEnabled ? 1 : 0.45)
    }
}

struct OADangerButtonStyle: ButtonStyle {
    @Environment(\.oaTokens) private var tokens
    @Environment(\.isEnabled) private var isEnabled

    let compact: Bool
    let fillWidth: Bool

    init(compact: Bool = false, fillWidth: Bool = false) {
        self.compact = compact
        self.fillWidth = fillWidth
    }

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: compact ? 12.5 : 14, weight: .semibold))
            .foregroundStyle(Color.white)
            .frame(maxWidth: fillWidth ? .infinity : nil)
            .padding(.horizontal, compact ? 10 : 14)
            .padding(.vertical, compact ? 6 : 9)
            .background(tokens.bad.opacity(configuration.isPressed ? 0.85 : 1.0))
            .clipShape(RoundedRectangle(cornerRadius: compact ? 7 : 9, style: .continuous))
            .opacity(isEnabled ? 1 : 0.45)
    }
}

private struct OptionalAccessibilityIdentifier: ViewModifier {
    let id: String?

    @ViewBuilder
    func body(content: Content) -> some View {
        if let id, !id.isEmpty {
            content.accessibilityIdentifier(id)
        } else {
            content
        }
    }
}
