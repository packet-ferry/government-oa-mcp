// 主窗口：WKWebView 加载本机工作台；本机令牌以 Cookie 注入；批准经 Touch ID（原生桥）。
import LocalAuthentication
import SwiftUI
import WebKit

struct WorkbenchView: NSViewRepresentable {
    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "oaApprove")
        let web = WKWebView(frame: .zero, configuration: cfg)
        web.navigationDelegate = context.coordinator
        context.coordinator.load(web)
        return web
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}

    @MainActor
    final class Coordinator: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
        func load(_ web: WKWebView) {
            let svc = LocalService.shared
            guard let token = try? svc.token() else {
                web.loadHTMLString("<p style='font:15px -apple-system;padding:24px'>找不到本机令牌：请确认核心服务已启动。</p>", baseURL: nil)
                return
            }
            // 服务端校验令牌后下发 HttpOnly Cookie 并跳回首页（令牌不留在页面地址中）
            var c = URLComponents(url: svc.baseURL, resolvingAgainstBaseURL: false)!
            c.path = "/"
            c.queryItems = [URLQueryItem(name: "local_login", value: token)]
            web.load(URLRequest(url: c.url!))
        }

        /// 只允许在本机工作台内导航；其他链接用系统浏览器打开
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if url.host == "127.0.0.1" || url.scheme == "about" || url.scheme == "data" || url.scheme == "blob" { return .allow }
            NSWorkspace.shared.open(url)
            return .cancel
        }

        /// 网页请求批准：Touch ID（或登录密码）验证，通过后由原生代码调用本机批准接口
        func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
            guard let body = message.body as? [String: Any], let ids = body["card_ids"] as? [String], !ids.isEmpty else { return (["error": "参数不正确"], nil) }
            let titles = (body["titles"] as? [String] ?? []).prefix(3).map { "《\($0.prefix(30))》" }.joined(separator: "、")
            let reason = "批准并提交 \(ids.count) 件公文：\(titles)\(ids.count > 3 ? " 等" : "")"
            let ctx = LAContext()
            ctx.localizedCancelTitle = "取消"
            do {
                guard try await ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) else { return (["cancelled": true], nil) }
            } catch {
                return (["cancelled": true], nil)
            }
            do {
                let r = try await LocalService.shared.approve(cardIds: ids)
                let rejected = r.rejected.map { ["card_id": $0.card_id, "reason": $0.reason] }
                return (["result": ["preview_id": r.preview_id as Any, "rejected": rejected]], nil)
            } catch {
                return (["error": error.localizedDescription], nil)
            }
        }
    }
}
