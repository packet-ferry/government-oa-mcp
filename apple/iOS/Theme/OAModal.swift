import SwiftUI

struct OAConfirmRequest: Identifiable, Sendable {
    let id: UUID
    let title: String
    let subtitle: String?
    let message: String
    let confirmLabel: String
    let cancelLabel: String
    let isDanger: Bool

    init(
        id: UUID = UUID(),
        title: String = "请确认",
        subtitle: String? = nil,
        message: String,
        confirmLabel: String = "确认",
        cancelLabel: String = "取消",
        isDanger: Bool = false
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.message = message
        self.confirmLabel = confirmLabel
        self.cancelLabel = cancelLabel
        self.isDanger = isDanger
    }
}

struct OAModalSheet<BodyContent: View, FooterContent: View>: View {
    @Environment(\.oaTokens) private var tokens

    let title: String
    let subtitle: String?
    let wide: Bool
    let onClose: () -> Void
    @ViewBuilder let bodyContent: () -> BodyContent
    @ViewBuilder let footerContent: () -> FooterContent

    init(
        title: String,
        subtitle: String? = nil,
        wide: Bool = false,
        onClose: @escaping () -> Void,
        @ViewBuilder bodyContent: @escaping () -> BodyContent,
        @ViewBuilder footerContent: @escaping () -> FooterContent
    ) {
        self.title = title
        self.subtitle = subtitle
        self.wide = wide
        self.onClose = onClose
        self.bodyContent = bodyContent
        self.footerContent = footerContent
    }

    var body: some View {
        ZStack {
            tokens.backdrop
                .ignoresSafeArea()
                .onTapGesture { onClose() }

            VStack(spacing: 0) {
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(title)
                            .font(OATypography.cardTitle)
                            .foregroundStyle(tokens.fg)
                        if let subtitle, !subtitle.isEmpty {
                            Text(subtitle)
                                .font(OATypography.meta)
                                .foregroundStyle(tokens.muted)
                        }
                    }
                    Spacer()
                    Button {
                        onClose()
                    } label: {
                        Text("✕")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(tokens.muted)
                            .frame(width: 28, height: 28)
                            .background(tokens.surface2)
                            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(tokens.line, lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("关闭")
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 14)

                Rectangle()
                    .fill(tokens.lineSubtle)
                    .frame(height: 1)

                ViewThatFits(in: .vertical) {
                    bodyContent()
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 18)
                        .padding(.vertical, 16)

                    ScrollView {
                        bodyContent()
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 18)
                            .padding(.vertical, 16)
                    }
                }
                .frame(maxHeight: 420)

                footerContent()
            }
            .frame(maxWidth: wide ? 720 : 540)
            .background(tokens.surface)
            .clipShape(RoundedRectangle(cornerRadius: tokens.radiusModal, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: tokens.radiusModal, style: .continuous)
                    .stroke(tokens.line, lineWidth: 1)
            )
            .oaShadow(tokens.shadowLg)
            .padding(.horizontal, 16)
            .transition(.oaFadeUp)
        }
        .animation(.oaFadeUp, value: title)
    }
}

extension OAModalSheet where FooterContent == EmptyView {
    init(
        title: String,
        subtitle: String? = nil,
        wide: Bool = false,
        onClose: @escaping () -> Void,
        @ViewBuilder bodyContent: @escaping () -> BodyContent
    ) {
        self.init(
            title: title,
            subtitle: subtitle,
            wide: wide,
            onClose: onClose,
            bodyContent: bodyContent,
            footerContent: { EmptyView() }
        )
    }
}

struct OAConfirmModalHost: View {
    @Environment(\.oaTokens) private var tokens

    let request: OAConfirmRequest
    let onResolve: (Bool) -> Void

    var body: some View {
        OAModalSheet(
            title: request.title,
            subtitle: request.subtitle,
            onClose: { onResolve(false) }
        ) {
            Text(request.message)
                .font(OATypography.body)
                .foregroundStyle(tokens.fg2)
                .fixedSize(horizontal: false, vertical: true)
        } footerContent: {
            VStack(spacing: 0) {
                Rectangle()
                    .fill(tokens.line)
                    .frame(height: 1)
                HStack(spacing: 8) {
                    Spacer()
                    Button(request.cancelLabel) {
                        onResolve(false)
                    }
                    .buttonStyle(OAGhostButtonStyle())
                    .accessibilityIdentifier("oa.modal.cancel")

                    Button(request.confirmLabel) {
                        onResolve(true)
                    }
                    .buttonStyle(ConfirmPrimaryButtonStyle(isDanger: request.isDanger))
                    .accessibilityIdentifier("oa.modal.confirm")
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 12)
                .background(tokens.surface2)
            }
        }
    }
}

private struct ConfirmPrimaryButtonStyle: ButtonStyle {
    @Environment(\.oaTokens) private var tokens
    let isDanger: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(Color.white)
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .background((isDanger ? tokens.bad : tokens.accent).opacity(configuration.isPressed ? 0.85 : 1.0))
            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
}
