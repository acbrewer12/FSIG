import UIKit
import WebKit
import SafariServices

/// Hosts the FSIG web app (https://hwfs.dpdns.org) and fills the gaps a bare web view
/// leaves on iPhone: printing, saving/sharing exported files, JavaScript dialogs,
/// camera and microphone access, phone/text/email links, pop-up windows and an
/// offline screen.
final class WebViewController: UIViewController {

    static let homeURL = URL(string: "https://hwfs.dpdns.org/")!

    /// Hosts that belong to the app and stay inside it.
    private static let appHosts: Set<String> = ["hwfs.dpdns.org", "acbrewer12.github.io"]

    /// Sign-in pages that must open inside the app so the result can come back to it.
    private static let authHostSuffixes = ["accounts.google.com", "firebaseapp.com", "googleapis.com"]

    private static let brandColor = UIColor(red: 0x2C / 255, green: 0x24 / 255, blue: 0x1D / 255, alpha: 1)

    private var webView: WKWebView!
    private weak var popupWebView: WKWebView?
    private weak var popupController: UIViewController?
    private let spinner = UIActivityIndicatorView(style: .large)
    private let offlineView = OfflineView()
    private var hasLoadedOnce = false
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    // MARK: - Setup

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.brandColor

        let contentController = WKUserContentController()
        contentController.add(self, name: "fsig")
        contentController.addUserScript(WKUserScript(source: Self.bridgeScript,
                                                     injectionTime: .atDocumentStart,
                                                     forMainFrameOnly: true))

        let config = WKWebViewConfiguration()
        config.userContentController = contentController
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0"
        config.applicationNameForUserAgent = "Mobile/15E148 FSIGiOS/\(version)"

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = Self.brandColor
        webView.scrollView.backgroundColor = Self.brandColor
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsLinkPreview = false
        webView.alpha = 0
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)

        spinner.color = .white
        spinner.hidesWhenStopped = true
        spinner.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(spinner)

        offlineView.isHidden = true
        offlineView.translatesAutoresizingMaskIntoConstraints = false
        offlineView.retryButton.addTarget(self, action: #selector(retryLoad), for: .touchUpInside)
        view.addSubview(offlineView)

        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: safe.topAnchor),
            webView.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            offlineView.topAnchor.constraint(equalTo: safe.topAnchor),
            offlineView.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            offlineView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            offlineView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])

        spinner.startAnimating()
        webView.load(URLRequest(url: Self.homeURL))
    }

    @objc private func retryLoad() {
        offlineView.isHidden = true
        spinner.startAnimating()
        if webView.url == nil || !hasLoadedOnce {
            webView.load(URLRequest(url: Self.homeURL))
        } else {
            webView.reload()
        }
    }

    private func showOffline() {
        spinner.stopAnimating()
        offlineView.isHidden = false
    }

    // MARK: - URL helpers

    private static func isAppHost(_ host: String?) -> Bool {
        guard let host = host?.lowercased() else { return false }
        return appHosts.contains(host)
    }

    private static func isAuthHost(_ host: String?) -> Bool {
        guard let host = host?.lowercased() else { return false }
        return authHostSuffixes.contains { host == $0 || host.hasSuffix("." + $0) }
    }

    /// Phone, text, email, maps, ntfy and other app links.
    private func openExternally(_ url: URL) {
        UIApplication.shared.open(url, options: [:]) { [weak self] opened in
            if !opened {
                self?.showMessage("No app on this iPhone can open this link.")
            }
        }
    }

    /// Web pages outside the app open in an in-app Safari sheet.
    private func openInBrowser(_ url: URL) {
        let safari = SFSafariViewController(url: url)
        safari.preferredControlTintColor = Self.brandColor
        presentOnTop(safari)
    }

    // MARK: - Presenting

    private func topViewController() -> UIViewController? {
        var top: UIViewController = self
        while let presented = top.presentedViewController, !presented.isBeingDismissed {
            top = presented
        }
        return top.view.window == nil ? nil : top
    }

    @discardableResult
    private func presentOnTop(_ controller: UIViewController) -> Bool {
        guard let top = topViewController() else { return false }
        if let popover = controller.popoverPresentationController {
            popover.sourceView = top.view
            popover.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.midY, width: 0, height: 0)
            popover.permittedArrowDirections = []
        }
        top.present(controller, animated: true)
        return true
    }

    private func showMessage(_ message: String) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        presentOnTop(alert)
    }

    // MARK: - Native features called from the page

    private func printPage(of source: WKWebView) {
        let info = UIPrintInfo(dictionary: nil)
        info.outputType = .general
        info.jobName = source.title?.isEmpty == false ? source.title! : "Holliday Welding & Fence"
        let printer = UIPrintInteractionController.shared
        printer.printInfo = info
        printer.printFormatter = source.viewPrintFormatter()
        _ = printer.present(animated: true, completionHandler: nil)
    }

    private func makeDownloadURL(for suggestedName: String) -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("Downloads", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var name = suggestedName.replacingOccurrences(of: "/", with: "-")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { name = "download" }
        let url = folder.appendingPathComponent(name)
        try? FileManager.default.removeItem(at: url)
        return url
    }

    /// Opens the share sheet so the file can be saved to Files, AirDropped, emailed, etc.
    private func shareFile(_ url: URL) {
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        presentOnTop(sheet)
    }

    private func saveAndShare(base64: String, filename: String) {
        guard let data = Data(base64Encoded: base64) else {
            showMessage("Sorry, that file could not be saved.")
            return
        }
        let url = makeDownloadURL(for: filename)
        do {
            try data.write(to: url)
            shareFile(url)
        } catch {
            showMessage("Sorry, that file could not be saved.")
        }
    }

    @objc private func closePopup() {
        dismissPopup()
    }

    private func dismissPopup() {
        popupController?.dismiss(animated: true)
        popupController = nil
        popupWebView = nil
    }

    // MARK: - Page bridge

    /// Runs before the page's own scripts. It routes window.print() and file
    /// exports (blob:/data: links with a download name) to native code, and tells
    /// the page it is running inside the iPhone app.
    private static let bridgeScript = """
    (function () {
      if (window.__fsigNativeBridge) return;
      window.__fsigNativeBridge = true;
      window.FSIG_IOS_APP = true;
      function post(msg) {
        try { window.webkit.messageHandlers.fsig.postMessage(msg); } catch (e) {}
      }
      window.print = function () { post({ type: 'print' }); };
      function isLocal(href) { return /^(blob|data):/i.test(href || ''); }
      function sendDownload(href, name) {
        fetch(href).then(function (r) { return r.blob(); }).then(function (blob) {
          var reader = new FileReader();
          reader.onloadend = function () {
            var s = String(reader.result || '');
            var i = s.indexOf(',');
            post({ type: 'download', filename: name || 'download', base64: i >= 0 ? s.slice(i + 1) : '' });
          };
          reader.readAsDataURL(blob);
        }).catch(function (e) { post({ type: 'error', message: String(e) }); });
      }
      var originalClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.hasAttribute('download') && isLocal(this.href)) {
          sendDownload(this.href, this.getAttribute('download'));
          return;
        }
        return originalClick.apply(this, arguments);
      };
      document.addEventListener('click', function (ev) {
        var a = ev.target && ev.target.closest ? ev.target.closest('a[download]') : null;
        if (a && isLocal(a.href)) {
          ev.preventDefault();
          ev.stopPropagation();
          sendDownload(a.href, a.getAttribute('download'));
        }
      }, true);
    })();
    """
}

// MARK: - WKScriptMessageHandler

extension WebViewController: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "print":
            printPage(of: message.webView ?? webView)
        case "download":
            let name = body["filename"] as? String ?? "download"
            let data = body["base64"] as? String ?? ""
            saveAndShare(base64: data, filename: name)
        case "error":
            showMessage("Sorry, that file could not be saved.")
        default:
            break
        }
    }
}

// MARK: - WKNavigationDelegate

extension WebViewController: WKNavigationDelegate {
    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else {
            decisionHandler(.allow)
            return
        }
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        switch scheme {
        case "http", "https":
            let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
            if webView === self.webView, isMainFrame,
               !Self.isAppHost(url.host), !Self.isAuthHost(url.host) {
                openInBrowser(url)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        case "about", "blob", "data":
            decisionHandler(.allow)
        default:
            openExternally(url)
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        var isAttachment = false
        if let http = navigationResponse.response as? HTTPURLResponse,
           let disposition = http.value(forHTTPHeaderField: "Content-Disposition") {
            isAttachment = disposition.lowercased().hasPrefix("attachment")
        }
        if navigationResponse.isForMainFrame && (isAttachment || !navigationResponse.canShowMIMEType) {
            decisionHandler(.download)
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === self.webView else { return }
        hasLoadedOnce = true
        spinner.stopAnimating()
        offlineView.isHidden = true
        if webView.alpha < 1 {
            UIView.animate(withDuration: 0.2) { webView.alpha = 1 }
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleLoadError(error, in: webView)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleLoadError(error, in: webView)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    private func handleLoadError(_ error: Error, in webView: WKWebView) {
        let nsError = error as NSError
        guard webView === self.webView, nsError.domain == NSURLErrorDomain,
              nsError.code != NSURLErrorCancelled else { return }
        showOffline()
    }
}

// MARK: - WKDownloadDelegate

extension WebViewController: WKDownloadDelegate {
    func download(_ download: WKDownload,
                  decideDestinationUsing response: URLResponse,
                  suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let url = makeDownloadURL(for: suggestedFilename)
        downloadDestinations[ObjectIdentifier(download)] = url
        completionHandler(url)
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let url = downloadDestinations.removeValue(forKey: ObjectIdentifier(download)) {
            shareFile(url)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
        showMessage("The download did not finish. Check your connection and try again.")
    }
}

// MARK: - WKUIDelegate

extension WebViewController: WKUIDelegate {
    /// window.open() and target="_blank" links.
    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, let scheme = url.scheme?.lowercased(),
           !["about", "blob", "data"].contains(scheme) {
            if scheme != "http" && scheme != "https" {
                openExternally(url)
                return nil
            }
            if !Self.isAppHost(url.host) && !Self.isAuthHost(url.host) {
                openInBrowser(url)
                return nil
            }
        }

        let popup = WKWebView(frame: .zero, configuration: configuration)
        popup.navigationDelegate = self
        popup.uiDelegate = self
        popup.backgroundColor = .black

        let holder = UIViewController()
        holder.view = popup
        holder.navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done,
                                                                   target: self,
                                                                   action: #selector(closePopup))
        let nav = UINavigationController(rootViewController: holder)
        nav.modalPresentationStyle = .pageSheet
        guard presentOnTop(nav) else { return nil }
        popupWebView = popup
        popupController = nav
        return popup
    }

    func webViewDidClose(_ webView: WKWebView) {
        if webView === popupWebView {
            dismissPopup()
        }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        if !presentOnTop(alert) { completionHandler() }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        if !presentOnTop(alert) { completionHandler(false) }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
            completionHandler(alert?.textFields?.first?.text ?? "")
        })
        if !presentOnTop(alert) { completionHandler(nil) }
    }

    /// Camera and microphone (photo capture, voice notes) for the app's own pages.
    func webView(_ webView: WKWebView,
                 requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(Self.isAppHost(origin.host) ? .grant : .prompt)
    }
}

// MARK: - Offline screen

private final class OfflineView: UIView {
    let retryButton = UIButton(type: .system)

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = UIColor(red: 0x2C / 255, green: 0x24 / 255, blue: 0x1D / 255, alpha: 1)

        let icon = UIImageView(image: UIImage(systemName: "wifi.slash"))
        icon.tintColor = .white
        icon.contentMode = .scaleAspectFit
        icon.heightAnchor.constraint(equalToConstant: 48).isActive = true

        let title = UILabel()
        title.text = "You're offline"
        title.font = .preferredFont(forTextStyle: .title2)
        title.textColor = .white

        let detail = UILabel()
        detail.text = "Holliday Welding & Fence needs a connection to load your jobs. Check Wi-Fi or cell signal and try again."
        detail.font = .preferredFont(forTextStyle: .body)
        detail.textColor = UIColor(white: 1, alpha: 0.75)
        detail.numberOfLines = 0
        detail.textAlignment = .center

        var config = UIButton.Configuration.filled()
        config.title = "Try again"
        config.baseBackgroundColor = UIColor(red: 0x8E / 255, green: 0x2C / 255, blue: 0x23 / 255, alpha: 1)
        config.baseForegroundColor = .white
        config.cornerStyle = .medium
        config.contentInsets = NSDirectionalEdgeInsets(top: 12, leading: 28, bottom: 12, trailing: 28)
        retryButton.configuration = config

        let stack = UIStackView(arrangedSubviews: [icon, title, detail, retryButton])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -32),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
}
