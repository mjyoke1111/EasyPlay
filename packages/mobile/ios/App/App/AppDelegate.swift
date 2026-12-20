import UIKit
import AVFoundation
import Network
import WebKit
import Capacitor

class EasyPlayBridgeViewController: CAPBridgeViewController {
    private var playingVideo = false

    override var prefersHomeIndicatorAutoHidden: Bool {
        return playingVideo
    }

    func setVideoPlaying(_ playing: Bool) {
        guard playingVideo != playing else { return }
        playingVideo = playing
        setNeedsUpdateOfHomeIndicatorAutoHidden()
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        if let wv = webView, let delegate = UIApplication.shared.delegate as? AppDelegate {
            delegate.attachNativeBridgeSynchronously(to: wv)
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if let delegate = UIApplication.shared.delegate as? AppDelegate {
            delegate.flushPendingDeepLinkIfReady()
        }
    }
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    private static let maxLanEntries = 64

    private struct DiscoveredLanServer {
        let name: String
        let host: String
        let url: String
        let port: Int
        let lastSeen: TimeInterval
    }

    var window: UIWindow?

    private let lanLock = NSLock()
    private let lanBrowserQueue = DispatchQueue(label: "app.easyplay.lan-browser", qos: .utility)
    private let audioSessionQueue = DispatchQueue(label: "app.easyplay.audio-session", qos: .userInitiated)
    private var lanBrowser: NWBrowser?
    private var lanStartScheduled = false
    private var lanRetryCount = 0
    private var lanResolvers: [String: NWConnection] = [:]
    private var discoveredServers: [String: DiscoveredLanServer] = [:]
    private var localProxy: LocalIosProxy?
    private var nativeAvPlayer: NativeAvPlayer?
    private weak var attachedWebView: WKWebView?
    private var pendingDeepLink: String?
    private var deepLinkDeliveryInFlight: String?

    private func withLanLock<T>(_ body: () -> T) -> T {
        lanLock.lock()
        defer { lanLock.unlock() }
        return body()
    }

    private func configureAudioSession() {
        if let av = nativeAvPlayer {
            av.configureAudioSession()
            return
        }
        audioSessionQueue.async { [weak self] in
            if let av = self?.nativeAvPlayer {
                av.configureAudioSession()
                return
            }
            let session = AVAudioSession.sharedInstance()
            do {
                // Preserve .playAndRecord while a Watch Party WebRTC voice call is active so mic capture isn't killed.
                if session.category == .playAndRecord {
                    try session.setActive(true)
                    return
                }
                if session.category != .playback || session.mode != .moviePlayback {
                    try session.setCategory(.playback, mode: .moviePlayback, options: [])
                }
                try session.setActive(true)
            } catch {}
        }
    }

    private func registerAudioSessionObservers() {
        let center = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()
        let observers: [(Notification.Name, Selector)] = [
            (AVAudioSession.interruptionNotification, #selector(handleAudioSessionInterruption(_:))),
            (AVAudioSession.routeChangeNotification, #selector(handleAudioRouteChange(_:))),
            (AVAudioSession.mediaServicesWereResetNotification, #selector(handleMediaServicesReset(_:)))
        ]
        for (name, selector) in observers {
            center.addObserver(self, selector: selector, name: name, object: session)
        }
    }

    @objc private func handleAudioSessionInterruption(_ notification: Notification) {
        guard let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: rawType) else { return }
        if type == .began {
            nativeAvPlayer?.pause()
            evalWebViewJs("window.dispatchEvent(new CustomEvent('easyplay:pause'))")
        } else if type == .ended {
            configureAudioSession()
        }
    }

    @objc private func handleAudioRouteChange(_ notification: Notification) {
        guard let rawReason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason) else { return }
        if reason == .oldDeviceUnavailable {
            nativeAvPlayer?.pause()
            evalWebViewJs("window.dispatchEvent(new CustomEvent('easyplay:pause'))")
        } else if reason == .newDeviceAvailable || reason == .categoryChange || reason == .override {
            configureAudioSession()
        }
    }

    @objc private func handleMediaServicesReset(_ notification: Notification) {
        configureAudioSession()
    }

    private func cancelConn(_ conn: NWConnection?) { conn?.stateUpdateHandler = nil; conn?.cancel() }

    private func scheduleLanRefresh(after delay: TimeInterval = 1.0) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in self?.notifyWebViewLanServers() }
    }

    private func activeWebView() -> WKWebView? {
        return attachedWebView ?? (self.window?.rootViewController as? CAPBridgeViewController)?.webView
    }

    private func evalWebViewJs(_ js: String) {
        DispatchQueue.main.async { [weak self] in
            self?.activeWebView()?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private static func jsStringLiteral(_ raw: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [raw], options: []),
           let arrJson = String(data: data, encoding: .utf8),
           arrJson.count >= 2 {
            let inner = String(arrJson.dropFirst().dropLast())
            return inner
                .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
                .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        }
        let escaped = raw
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
            .replacingOccurrences(of: "\n", with: "\\n")
            .replacingOccurrences(of: "\r", with: "")
        return "\"\(escaped)\""
    }

    private static let queryValueAllowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
    private static let allowedDeepLinkRoutes: Set<String> = [
        "", "home", "title", "movie", "series", "anime", "play", "watch", "search",
        "iptv", "sports", "downloads", "settings", "pair", "stremio", "library",
        "mylist", "continue", "open", "import", "local", "multiview", "party", "perf"
    ]

    private static func isBlockedDeepLinkHost(_ rawHost: String?) -> Bool {
        guard var h = rawHost?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !h.isEmpty else { return true }
        if h.hasPrefix("[") && h.hasSuffix("]") && h.count >= 2 {
            h = String(h.dropFirst().dropLast())
        }
        if let pctIdx = h.firstIndex(of: "%") {
            h = String(h[..<pctIdx])
        }
        while h.hasSuffix(".") {
            h = String(h.dropLast())
        }
        if h.isEmpty { return true }
        if h == "localhost" || h.hasSuffix(".localhost") || h.hasSuffix(".local")
            || h == "localhost.localdomain" || h.hasSuffix(".localhost.localdomain")
            || h == "ip6-localhost" || h == "ip6-loopback"
            || h == "metadata.google.internal" || h.hasSuffix(".metadata.google.internal")
            || h == "metadata.goog" || h.hasSuffix(".metadata.goog")
            || h == "metadata" || h == "instance-data"
            || h == "0" || h == "0.0.0.0" || h == "::" || h == "::1" {
            return true
        }
        return LocalIosProxy.isDisallowedIpLiteral(h)
    }

    private static func containsBadDeepLinkScheme(_ raw: String) -> Bool {
        if raw.isEmpty { return false }
        let badPrefixes = ["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]
        let once = raw.removingPercentEncoding ?? raw
        let twice = once.removingPercentEncoding ?? once
        for candidate in [raw, once, twice] {
            if candidate.unicodeScalars.contains(where: { $0.value < 0x20 || ($0.value >= 0x7f && $0.value <= 0x9f) }) {
                return true
            }
            let lower = candidate.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if badPrefixes.contains(where: { lower.hasPrefix($0) }) { return true }
        }
        return false
    }

    private func normalizeIncomingDeepLink(_ url: URL) -> String? {
        let scheme = url.scheme?.lowercased() ?? ""
        let raw = url.absoluteString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty, raw.count <= 1024 else { return nil }
        if raw.unicodeScalars.contains(where: { $0.value < 0x20 || ($0.value >= 0x7f && $0.value <= 0x9f) }) { return nil }
        let lowerRaw = raw.lowercased()
        if lowerRaw.contains("/../") || lowerRaw.hasSuffix("/..") || lowerRaw.contains("\\..\\") || lowerRaw.contains("%2e%2e") { return nil }
        if scheme == "easyplay" {
            guard url.user == nil, url.password == nil else { return nil }
            if let frag = url.fragment, Self.containsBadDeepLinkScheme(frag) { return nil }
            let hostPart = (url.host ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let pathPart = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).split(separator: "/").first.map { String($0).lowercased() } ?? ""
            let route = hostPart.isEmpty ? pathPart : hostPart
            guard Self.allowedDeepLinkRoutes.contains(route) else { return nil }
            if let comps = URLComponents(url: url, resolvingAgainstBaseURL: false), let items = comps.queryItems {
                guard items.count <= 64 else { return nil }
                for item in items {
                    let k = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
                    let v = (item.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if k.count > 64 || v.count > 512 || Self.containsBadDeepLinkScheme(k) || Self.containsBadDeepLinkScheme(v) {
                        return nil
                    }
                    let vLower = v.lowercased()
                    if vLower.hasPrefix("http:") || vLower.hasPrefix("https:") || vLower.hasPrefix("ws:") || vLower.hasPrefix("wss:") {
                        guard let qUrl = URL(string: v),
                              qUrl.user == nil, qUrl.password == nil,
                              !Self.isBlockedDeepLinkHost(qUrl.host) else {
                            return nil
                        }
                    } else if vLower.hasPrefix("stremio://") || vLower.hasPrefix("nuvio://") {
                        guard let nestedUrl = URL(string: v),
                              normalizeIncomingDeepLink(nestedUrl) != nil else {
                            return nil
                        }
                    }
                }
            }
            return raw
        }
        if scheme == "stremio" || scheme == "nuvio" {
            guard lowerRaw.hasPrefix("\(scheme)://") else { return nil }
            var rest = String(raw.dropFirst(scheme.count + 3))
            while rest.hasPrefix("/") { rest.removeFirst() }
            guard !rest.isEmpty, rest.count <= 512 else { return nil }
            let lower = rest.lowercased()
            let httpsTarget = (lower.hasPrefix("http://") || lower.hasPrefix("https://")) ? rest : "https://\(rest)"
            guard let parsed = URL(string: httpsTarget),
                  let pScheme = parsed.scheme?.lowercased(), (pScheme == "https" || pScheme == "http"),
                  parsed.user == nil, parsed.password == nil,
                  !Self.isBlockedDeepLinkHost(parsed.host) else { return nil }
            let normalized = parsed.absoluteString
            let normLower = normalized.lowercased()
            guard normalized.count <= 512,
                  !normLower.contains("/../"), !normLower.hasSuffix("/.."), !normLower.contains("%2e%2e") else { return nil }
            let encoded = normalized.addingPercentEncoding(withAllowedCharacters: Self.queryValueAllowed) ?? normalized
            return "easyplay://import?url=\(encoded)"
        }
        return nil
    }

    private func handleEasyPlayDeepLink(_ url: URL) {
        guard let urlString = normalizeIncomingDeepLink(url) else { return }
        let deliver = { [weak self] in
            guard let self = self else { return }
            if self.deepLinkDeliveryInFlight != urlString {
                self.deepLinkDeliveryInFlight = nil
            }
            self.pendingDeepLink = urlString
            self.flushPendingDeepLinkIfReady(retryRemaining: 20)
        }
        if Thread.isMainThread {
            deliver()
        } else {
            DispatchQueue.main.async(execute: deliver)
        }
    }

    func flushPendingDeepLinkIfReady(retryRemaining: Int = 20) {
        let attempt = { [weak self] in
            guard let self = self, let pending = self.pendingDeepLink, !pending.isEmpty else { return }
            if self.deepLinkDeliveryInFlight == pending { return }
            guard let wv = self.activeWebView(),
                  !wv.isLoading,
                  let curUrl = wv.url,
                  curUrl.scheme?.lowercased() != "about" else {
                if retryRemaining > 0 {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                        self?.flushPendingDeepLinkIfReady(retryRemaining: retryRemaining - 1)
                    }
                }
                return
            }
            self.deepLinkDeliveryInFlight = pending
            let literal = Self.jsStringLiteral(pending)
            let js = "(function(u){try{window.__easyplayPendingDeepLink=u;window.dispatchEvent(new CustomEvent('easyplay:deeplink',{detail:u}));return true;}catch(e){return false;}})(\(literal));"
            wv.evaluateJavaScript(js) { [weak self] result, error in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    if self.deepLinkDeliveryInFlight == pending {
                        self.deepLinkDeliveryInFlight = nil
                    }
                    let delivered = (error == nil) && ((result as? Bool) ?? true)
                    if delivered {
                        if self.pendingDeepLink == pending {
                            self.pendingDeepLink = nil
                        }
                    } else if retryRemaining > 0 {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                            self?.flushPendingDeepLinkIfReady(retryRemaining: retryRemaining - 1)
                        }
                    }
                }
            }
        }
        if Thread.isMainThread {
            attempt()
        } else {
            DispatchQueue.main.async(execute: attempt)
        }
    }

    func discoveredLanServersJson() -> String {
        let snapshot = withLanLock { Array(discoveredServers.values) }
        let payload: [[String: Any]] = snapshot.map {
            ["name": $0.name, "url": $0.url, "host": $0.host, "port": $0.port]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let json = String(data: data, encoding: .utf8) else { return "[]" }
        return json
    }

    private func notifyWebViewLanServers(retryRemaining: Int = 3) {
        let json = discoveredLanServersJson()
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let webView = self.activeWebView()
            guard let wv = webView, !wv.isLoading else {
                if retryRemaining > 0 {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                        self?.notifyWebViewLanServers(retryRemaining: retryRemaining - 1)
                    }
                }
                return
            }
            let js = "(function(list){try{window.__easyplayIosServers=list;window.dispatchEvent(new CustomEvent('easyplay:lan-servers',{detail:list}));}catch(e){}})(\(json));"
            wv.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func extractHostString(_ host: NWEndpoint.Host) -> String {
        switch host {
        case .ipv4(let addr):
            let b = Array(addr.rawValue)
            guard b.count == 4 else { return "" }
            let raw = "\(b[0]).\(b[1]).\(b[2]).\(b[3])"
            return (raw.hasPrefix("127.") || raw.hasPrefix("169.254.") || raw == "0.0.0.0") ? "" : raw
        case .ipv6(let addr):
            let full = "\(addr)"
            let raw = full.firstIndex(of: "%").map { String(full[..<$0]) } ?? full
            return (raw == "::1" || raw.lowercased().hasPrefix("fe80:")) ? "" : raw
        case .name(let hostname, _):
            return hostname.trimmingCharacters(in: .whitespacesAndNewlines)
        @unknown default:
            return ""
        }
    }

    private func startLanDiscovery() {
        stopLanDiscovery()
        let params = NWParameters()
        params.includePeerToPeer = false
        let browser = NWBrowser(for: .bonjour(type: "_easyplay._tcp", domain: "local."), using: params)
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            self?.handleLanBrowseResults(results)
        }
        browser.stateUpdateHandler = { [weak self, weak browser] state in
            guard let self = self else { return }
            switch state {
            case .ready:
                self.withLanLock { self.lanRetryCount = 0 }
            case .failed(_):
                let (failedBrowser, resolvers, canRetry): (NWBrowser?, [NWConnection], Bool) = self.withLanLock {
                    guard self.lanBrowser === browser else { return (nil, [], false) }
                    let current = self.lanBrowser
                    self.lanBrowser = nil
                    let r = Array(self.lanResolvers.values)
                    self.lanResolvers.removeAll()
                    let retry = self.lanRetryCount < 2
                    if retry {
                        self.lanRetryCount += 1
                        self.lanStartScheduled = true
                    }
                    return (current, r, retry)
                }
                failedBrowser?.browseResultsChangedHandler = nil
                failedBrowser?.stateUpdateHandler = nil
                failedBrowser?.cancel()
                resolvers.forEach { self.cancelConn($0) }
                if canRetry {
                    self.lanBrowserQueue.asyncAfter(deadline: .now() + 2.0) { [weak self] in
                        guard let self = self else { return }
                        DispatchQueue.main.async {
                            let shouldStart = self.withLanLock { () -> Bool in
                                let s = self.lanStartScheduled
                                self.lanStartScheduled = false
                                return s && self.lanBrowser == nil && UIApplication.shared.applicationState == .active
                            }
                            if shouldStart {
                                self.startLanDiscovery()
                            }
                        }
                    }
                }
            case .cancelled:
                self.withLanLock {
                    if self.lanBrowser === browser {
                        self.lanBrowser = nil
                    }
                }
            default:
                break
            }
        }
        withLanLock {
            lanStartScheduled = false
            lanBrowser = browser
        }
        browser.start(queue: lanBrowserQueue)
    }

    private func handleLanBrowseResults(_ results: Set<NWBrowser.Result>) {
        let (toResolve, staleConnections, changed): ([(String, String, NWEndpoint)], [NWConnection], Bool) = withLanLock {
            let now = Date().timeIntervalSinceReferenceDate
            var activeKeys = Set<String>()
            var resolveList: [(String, String, NWEndpoint)] = []
            var stale: [NWConnection] = []
            var didChange = false
            for result in results {
                if case let .service(name: name, type: _, domain: domain, interface: _) = result.endpoint {
                    let key = "\(name)@\(domain)"
                    activeKeys.insert(key)
                    if let existing = discoveredServers[key] {
                        discoveredServers[key] = DiscoveredLanServer(
                            name: existing.name,
                            host: existing.host,
                            url: existing.url,
                            port: existing.port,
                            lastSeen: now
                        )
                    } else if lanResolvers[key] == nil && (lanResolvers.count + resolveList.count) < Self.maxLanEntries {
                        resolveList.append((key, name, result.endpoint))
                    }
                }
            }
            for key in Array(discoveredServers.keys) where !activeKeys.contains(key) {
                discoveredServers.removeValue(forKey: key)
                didChange = true
            }
            for key in Array(lanResolvers.keys) where !activeKeys.contains(key) {
                if let conn = lanResolvers.removeValue(forKey: key) { stale.append(conn) }
            }
            while discoveredServers.count > Self.maxLanEntries {
                if let oldestKey = discoveredServers.min(by: { $0.value.lastSeen < $1.value.lastSeen })?.key {
                    discoveredServers.removeValue(forKey: oldestKey)
                    didChange = true
                } else {
                    break
                }
            }
            return (resolveList, stale, didChange)
        }

        for conn in staleConnections { cancelConn(conn) }
        if changed { notifyWebViewLanServers() }

        for (key, name, endpoint) in toResolve {
            let tcpParams = NWParameters.tcp
            let conn = NWConnection(to: endpoint, using: tcpParams)
            let registered = withLanLock { () -> Bool in
                guard lanBrowser != nil,
                      discoveredServers[key] == nil,
                      lanResolvers[key] == nil,
                      lanResolvers.count < Self.maxLanEntries else { return false }
                lanResolvers[key] = conn; return true
            }
            guard registered else { continue }

            conn.stateUpdateHandler = { [weak self, weak conn] state in
                guard let self = self else { return }
                switch state {
                case .ready:
                    var resolvedServer: DiscoveredLanServer?
                    if let remote = conn?.currentPath?.remoteEndpoint,
                       case let .hostPort(host: nwHost, port: nwPort) = remote {
                        let rawHost = self.extractHostString(nwHost), portNum = Int(nwPort.rawValue)
                        if !rawHost.isEmpty && portNum > 0 {
                            let urlHost = rawHost.contains(":") ? "[\(rawHost)]" : rawHost
                            let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
                            resolvedServer = DiscoveredLanServer(
                                name: clean.isEmpty ? "easyPLAY (\(rawHost))" : clean,
                                host: rawHost,
                                url: "http://\(urlHost):\(portNum)",
                                port: portNum,
                                lastSeen: Date().timeIntervalSinceReferenceDate
                            )
                        }
                    }
                    self.withLanLock {
                        self.lanResolvers.removeValue(forKey: key)
                        if let server = resolvedServer {
                            if self.discoveredServers[key] == nil && self.discoveredServers.count >= Self.maxLanEntries {
                                if let oldestKey = self.discoveredServers.min(by: { $0.value.lastSeen < $1.value.lastSeen })?.key {
                                    self.discoveredServers.removeValue(forKey: oldestKey)
                                }
                            }
                            self.discoveredServers[key] = server
                        }
                    }
                    self.cancelConn(conn)
                    if resolvedServer != nil { self.notifyWebViewLanServers() }
                case .failed(_), .cancelled:
                    self.withLanLock { if self.lanResolvers[key] === conn { self.lanResolvers.removeValue(forKey: key) } }
                    conn?.stateUpdateHandler = nil
                default: break
                }
            }
            conn.start(queue: lanBrowserQueue)

            lanBrowserQueue.asyncAfter(deadline: .now() + 4.0) { [weak self, weak conn] in
                guard let self = self, let active = conn else { return }
                if self.withLanLock({ guard self.lanResolvers[key] === active else { return false }; self.lanResolvers.removeValue(forKey: key); return true }) {
                    self.cancelConn(active)
                }
            }
        }
    }

    private func stopLanDiscovery(clearDiscovered: Bool = false) {
        let (browser, resolvers): (NWBrowser?, [NWConnection]) = withLanLock {
            lanStartScheduled = false
            let b = lanBrowser; lanBrowser = nil
            let r = Array(lanResolvers.values); lanResolvers.removeAll()
            if clearDiscovered { discoveredServers.removeAll() }
            return (b, r)
        }
        browser?.browseResultsChangedHandler = nil; browser?.stateUpdateHandler = nil; browser?.cancel()
        resolvers.forEach { cancelConn($0) }
    }

    private func startLocalProxyAndAvPlayer() {
        let proxy: LocalIosProxy
        if let existing = localProxy {
            proxy = existing
        } else {
            let created = LocalIosProxy()
            localProxy = created
            proxy = created
        }
        if nativeAvPlayer == nil {
            nativeAvPlayer = NativeAvPlayer(localProxy: proxy)
        }
        proxy.start { [weak self] _ in
            self?.nativeAvPlayer?.pushProxyBaseUrl()
        }
    }

    func attachNativeBridgeSynchronously(to webView: WKWebView) {
        attachedWebView = webView
        startLocalProxyAndAvPlayer()
        nativeAvPlayer?.attach(to: webView)
        if pendingDeepLink != nil {
            flushPendingDeepLinkIfReady(retryRemaining: 20)
        }
    }

    private func attachNativeBridgeIfNeeded(retryRemaining: Int = 12) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if let wv = self.activeWebView() {
                self.attachedWebView = wv
                self.nativeAvPlayer?.attach(to: wv)
                return
            }
            if retryRemaining > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                    self?.attachNativeBridgeIfNeeded(retryRemaining: retryRemaining - 1)
                }
            }
        }
    }

    deinit {
        stopLanDiscovery(clearDiscovered: true)
        localProxy?.stop()
        NotificationCenter.default.removeObserver(self)
    }

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        registerAudioSessionObservers()
        startLocalProxyAndAvPlayer()
        attachNativeBridgeIfNeeded()
        configureAudioSession()
        if let launchUrl = launchOptions?[.url] as? URL,
           let scheme = launchUrl.scheme?.lowercased(),
           scheme == "easyplay" || scheme == "stremio" || scheme == "nuvio" {
            handleEasyPlayDeepLink(launchUrl)
        }
        // Defer Bonjour LAN discovery past first paint so NWBrowser doesn't contend with cold boot.
        withLanLock { lanStartScheduled = true }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self = self else { return }
            let shouldStart = self.withLanLock { () -> Bool in
                let scheduled = self.lanStartScheduled
                self.lanStartScheduled = false
                return scheduled && self.lanBrowser == nil
            }
            if shouldStart {
                self.startLanDiscovery()
                self.scheduleLanRefresh()
            }
        }
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {}
    func applicationDidEnterBackground(_ application: UIApplication) {
        withLanLock { lanRetryCount = 0 }
        stopLanDiscovery(clearDiscovered: true)
    }
    func applicationWillEnterForeground(_ application: UIApplication) {
        startLocalProxyAndAvPlayer()
        let shouldStart = withLanLock { !lanStartScheduled && lanBrowser == nil }
        if shouldStart { startLanDiscovery() }
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        configureAudioSession()
        if localProxy == nil || localProxy?.port == 0 {
            startLocalProxyAndAvPlayer()
        }
        attachNativeBridgeIfNeeded(retryRemaining: 5)
        nativeAvPlayer?.handleAppDidBecomeActive()
        if pendingDeepLink != nil {
            flushPendingDeepLinkIfReady(retryRemaining: 12)
        }
        let (needsBrowser, hasServers) = withLanLock { (lanBrowser == nil && !lanStartScheduled, !discoveredServers.isEmpty) }
        if needsBrowser { startLanDiscovery() }
        if hasServers { notifyWebViewLanServers() }
        scheduleLanRefresh()
    }

    func applicationWillTerminate(_ application: UIApplication) {
        nativeAvPlayer?.destroy()
        nativeAvPlayer = nil
        localProxy?.stop()
        localProxy = nil
        stopLanDiscovery(clearDiscovered: true)
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        let handledByCap = ApplicationDelegateProxy.shared.application(app, open: url, options: options)
        if let scheme = url.scheme?.lowercased(), scheme == "easyplay" || scheme == "stremio" || scheme == "nuvio" {
            handleEasyPlayDeepLink(url)
            return true
        }
        return handledByCap
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }
}
