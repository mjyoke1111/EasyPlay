import Foundation
import Network

/// Lightweight on-device loopback HTTP/HLS proxy for Easy Play iOS & iPadOS.
/// Binds an ephemeral port strictly on 127.0.0.1 via Network.framework (NWListener),
/// injects custom Referer/Origin/User-Agent/Cookie headers, rewrites HLS .m3u8
/// playlists (including EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA URI attributes), and
/// streams binary segments & RFC 7233 Range responses directly without buffering.
final class LocalIosProxy {
    private static let defaultUserAgent =
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
    private static let maxRequestHeaderBytes = 32 * 1024
    fileprivate static let maxManifestBytes = 4 * 1024 * 1024
    private static let headerEndMarker = Data([0x0D, 0x0A, 0x0D, 0x0A])
    private static let queryValueAllowed: CharacterSet = {
        var cs = CharacterSet.alphanumerics
        cs.insert(charactersIn: "-._~")
        return cs
    }()

    private struct ProxyParams {
        let method: String
        let targetUrl: String
        let proxyBase: String
        let ua: String
        let ref: String
        let origin: String
        let ck: String
        let clientRange: String
    }

    private final class StreamContext {
        let conn: NWConnection
        let params: ProxyParams
        let lock = NSLock()
        var status: Int = 200
        var contentType: String = ""
        var contentRange: String = ""
        var acceptRanges: String = "bytes"
        var contentLength: Int64 = -1
        var finalUrl: String
        var candidateManifest: Bool = false
        var decided: Bool = false
        var bufferingManifest: Bool = false
        var headersSent: Bool = false
        var closed: Bool = false
        var redirectCount: Int = 0
        var buffer = Data()
        weak var task: URLSessionDataTask?

        init(conn: NWConnection, params: ProxyParams) {
            self.conn = conn
            self.params = params
            self.finalUrl = params.targetUrl
        }
    }

    private final class SessionDelegate: NSObject, URLSessionDataDelegate {
        private let lock = NSLock()
        private var contexts: [Int: StreamContext] = [:]

        func register(_ ctx: StreamContext, for taskId: Int) {
            lock.lock()
            contexts[taskId] = ctx
            lock.unlock()
        }

        func context(for taskId: Int) -> StreamContext? {
            lock.lock()
            let ctx = contexts[taskId]
            lock.unlock()
            return ctx
        }

        func remove(taskId: Int) -> StreamContext? {
            lock.lock()
            let ctx = contexts.removeValue(forKey: taskId)
            lock.unlock()
            return ctx
        }

        func cancelAll() {
            lock.lock()
            let all = Array(contexts.values)
            contexts.removeAll()
            lock.unlock()
            for ctx in all {
                ctx.task?.cancel()
                ctx.conn.cancel()
            }
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            guard let ctx = context(for: task.taskIdentifier),
                  let nextUrl = request.url,
                  LocalIosProxy.isAllowedUpstreamUrl(nextUrl) else {
                completionHandler(nil)
                return
            }
            ctx.lock.lock()
            ctx.redirectCount += 1
            let hopCount = ctx.redirectCount
            ctx.lock.unlock()
            if hopCount > 6 {
                completionHandler(nil)
                return
            }
            var redirected = URLRequest(url: nextUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
            redirected.httpMethod = ctx.params.method
            redirected.httpShouldHandleCookies = false
            LocalIosProxy.applyHeaders(
                to: &redirected,
                ua: ctx.params.ua,
                ref: ctx.params.ref,
                origin: ctx.params.origin,
                ck: LocalIosProxy.sameHostCookie(targetUrl: nextUrl.absoluteString, baseHost: LocalIosProxy.hostOf(ctx.params.targetUrl), ck: ctx.params.ck),
                range: ctx.params.clientRange
            )
            completionHandler(redirected)
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            didReceive response: URLResponse,
            completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
        ) {
            guard let ctx = context(for: dataTask.taskIdentifier) else {
                completionHandler(.cancel)
                return
            }
            guard let http = response as? HTTPURLResponse else {
                completionHandler(.cancel)
                return
            }
            let status = http.statusCode
            let ctype = http.value(forHTTPHeaderField: "Content-Type") ?? ""
            let crange = http.value(forHTTPHeaderField: "Content-Range") ?? ""
            let aranges = http.value(forHTTPHeaderField: "Accept-Ranges") ?? "bytes"
            let finalUrl = http.url?.absoluteString ?? ctx.params.targetUrl
            let lowerUrl = finalUrl.lowercased()
            let lowerCt = ctype.lowercased()
            let looksM3u8 = LocalIosProxy.looksLikeM3u8(lowerUrl: lowerUrl, lowerContentType: lowerCt)
            let canPeek = ctx.params.method == "GET" && status < 400 && ctx.params.clientRange.isEmpty
                && (looksM3u8 || lowerCt.contains("text/plain") || lowerCt.contains("octet-stream") || lowerCt.isEmpty)

            ctx.lock.lock()
            ctx.status = status
            ctx.contentType = ctype
            ctx.contentRange = crange
            ctx.acceptRanges = aranges
            ctx.contentLength = http.expectedContentLength
            ctx.finalUrl = finalUrl
            ctx.candidateManifest = canPeek
            if !canPeek {
                ctx.decided = true
                ctx.bufferingManifest = false
                ctx.headersSent = true
            }
            let shouldSendNow = !canPeek && !ctx.closed
            ctx.lock.unlock()

            if shouldSendNow {
                let headerData = LocalIosProxy.buildStreamResponseHeaders(
                    status: status,
                    contentType: ctype,
                    contentRange: crange,
                    acceptRanges: aranges,
                    contentLength: http.expectedContentLength
                )
                ctx.conn.send(content: headerData, completion: .contentProcessed { _ in })
            }
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            guard let ctx = context(for: dataTask.taskIdentifier), !data.isEmpty else { return }

            var toSend: Data?
            var overflowError = false

            ctx.lock.lock()
            if ctx.closed {
                ctx.lock.unlock()
                dataTask.cancel()
                return
            }
            if !ctx.decided {
                ctx.buffer.append(data)
                if ctx.buffer.count >= 64 || LocalIosProxy.startsWithExtM3u(ctx.buffer) {
                    ctx.decided = true
                    let isM3u8 = LocalIosProxy.startsWithExtM3u(ctx.buffer)
                        || LocalIosProxy.looksLikeM3u8(lowerUrl: ctx.finalUrl.lowercased(), lowerContentType: ctx.contentType.lowercased())
                    if isM3u8 {
                        ctx.bufferingManifest = true
                        if ctx.buffer.count > LocalIosProxy.maxManifestBytes {
                            overflowError = true
                            ctx.closed = true
                        }
                    } else {
                        ctx.bufferingManifest = false
                        ctx.headersSent = true
                        var packet = LocalIosProxy.buildStreamResponseHeaders(
                            status: ctx.status,
                            contentType: ctx.contentType,
                            contentRange: ctx.contentRange,
                            acceptRanges: ctx.acceptRanges,
                            contentLength: ctx.contentLength
                        )
                        packet.append(ctx.buffer)
                        ctx.buffer.removeAll(keepingCapacity: false)
                        toSend = packet
                    }
                }
            } else if ctx.bufferingManifest {
                ctx.buffer.append(data)
                if ctx.buffer.count > LocalIosProxy.maxManifestBytes {
                    overflowError = true
                    ctx.closed = true
                }
            } else {
                toSend = data
            }
            ctx.lock.unlock()

            if overflowError {
                dataTask.cancel()
                LocalIosProxy.sendJsonAndClose(conn: ctx.conn, status: 502, json: "{\"error\":\"manifest too large\"}")
                return
            }
            if let payload = toSend {
                ctx.conn.send(content: payload, completion: .contentProcessed { error in
                    if error != nil {
                        dataTask.cancel()
                    }
                })
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            guard let ctx = remove(taskId: task.taskIdentifier) else { return }

            ctx.lock.lock()
            if ctx.closed {
                ctx.lock.unlock()
                return
            }
            let headersAlreadySent = ctx.headersSent
            let buffered = ctx.buffer
            let isM3u8 = ctx.bufferingManifest
                || (!ctx.decided && (LocalIosProxy.startsWithExtM3u(buffered)
                    || LocalIosProxy.looksLikeM3u8(lowerUrl: ctx.finalUrl.lowercased(), lowerContentType: ctx.contentType.lowercased())))
            ctx.closed = true
            ctx.buffer.removeAll(keepingCapacity: false)
            ctx.lock.unlock()

            if let err = error {
                if !headersAlreadySent {
                    let msg = LocalIosProxy.jsonEscape(err.localizedDescription)
                    LocalIosProxy.sendJsonAndClose(conn: ctx.conn, status: 502, json: "{\"error\":\(msg)}")
                } else {
                    ctx.conn.cancel()
                }
                return
            }

            if headersAlreadySent {
                ctx.conn.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                    ctx.conn.cancel()
                })
                return
            }

            if isM3u8, let rawText = String(data: buffered, encoding: .utf8), rawText.contains("#EXTM3U") {
                let rewritten = LocalIosProxy.rewriteM3u8(
                    text: rawText,
                    baseUrl: ctx.finalUrl,
                    proxyBase: ctx.params.proxyBase,
                    ua: ctx.params.ua,
                    ref: ctx.params.ref,
                    origin: ctx.params.origin,
                    ck: ctx.params.ck
                )
                let body = Data(rewritten.utf8)
                LocalIosProxy.sendPayloadAndClose(
                    conn: ctx.conn,
                    method: ctx.params.method,
                    status: ctx.status,
                    contentType: "application/vnd.apple.mpegurl; charset=utf-8",
                    cacheControl: "no-store",
                    body: body
                )
                return
            }

            LocalIosProxy.sendPayloadAndClose(
                conn: ctx.conn,
                method: ctx.params.method,
                status: ctx.status,
                contentType: ctx.contentType.isEmpty ? "application/octet-stream" : ctx.contentType,
                cacheControl: ctx.status >= 400 ? "no-store" : "private, max-age=300",
                body: buffered
            )
        }
    }

    private let listenerQueue = DispatchQueue(label: "app.easyplay.ios-proxy.listener", qos: .userInitiated)
    private let connQueue = DispatchQueue(label: "app.easyplay.ios-proxy.conn", qos: .userInitiated, attributes: .concurrent)
    private let stateLock = NSLock()
    private let sessionDelegate = SessionDelegate()
    private var urlSession: URLSession?
    private var listener: NWListener?
    private var _port: UInt16 = 0
    private var onReadyCallback: ((UInt16) -> Void)?

    var port: UInt16 {
        stateLock.lock()
        let p = _port
        stateLock.unlock()
        return p
    }

    var baseUrl: String {
        let p = port
        return p > 0 ? "http://127.0.0.1:\(p)" : ""
    }

    func start(onReady: ((UInt16) -> Void)? = nil) {
        stateLock.lock()
        if let cb = onReady {
            onReadyCallback = cb
        }
        if listener != nil {
            let currentPort = _port
            stateLock.unlock()
            if currentPort > 0 {
                onReady?(currentPort)
            }
            return
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpMaximumConnectionsPerHost = 12
        cfg.timeoutIntervalForRequest = 20
        cfg.timeoutIntervalForResource = 120
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.urlCache = nil
        let delegateQueue = OperationQueue()
        delegateQueue.name = "app.easyplay.ios-proxy.urlsession"
        delegateQueue.maxConcurrentOperationCount = 8
        let session = URLSession(configuration: cfg, delegate: sessionDelegate, delegateQueue: delegateQueue)
        urlSession = session

        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        guard let newListener = try? NWListener(using: params) else {
            stateLock.unlock()
            return
        }
        listener = newListener
        stateLock.unlock()

        let sem = DispatchSemaphore(value: 0)
        var signaled = false
        let signalOnce: () -> Void = { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let shouldSignal = !signaled
            signaled = true
            self.stateLock.unlock()
            if shouldSignal {
                sem.signal()
            }
        }

        newListener.stateUpdateHandler = { [weak self, weak newListener] state in
            guard let self = self else { return }
            switch state {
            case .ready:
                let boundPort = newListener?.port?.rawValue ?? 0
                self.stateLock.lock()
                self._port = boundPort
                let cb = self.onReadyCallback
                self.stateLock.unlock()
                signalOnce()
                if boundPort > 0 {
                    cb?(boundPort)
                }
            case .failed(_), .cancelled:
                self.stateLock.lock()
                if self.listener === newListener {
                    self.listener = nil
                }
                self._port = 0
                self.stateLock.unlock()
                signalOnce()
            default:
                break
            }
        }

        newListener.newConnectionHandler = { [weak self] conn in
            self?.handleConnection(conn)
        }
        newListener.start(queue: listenerQueue)
        _ = sem.wait(timeout: .now() + .milliseconds(200))
    }

    func stop() {
        stateLock.lock()
        let activeListener = listener
        let activeSession = urlSession
        listener = nil
        urlSession = nil
        _port = 0
        onReadyCallback = nil
        stateLock.unlock()

        activeListener?.stateUpdateHandler = nil
        activeListener?.newConnectionHandler = nil
        activeListener?.cancel()
        sessionDelegate.cancelAll()
        activeSession?.invalidateAndCancel()
    }

    deinit {
        stop()
    }

    func buildProxyUrl(target: String, headers: [String: String]) -> String {
        let base = baseUrl
        guard !base.isEmpty else { return target }
        var ua = ""
        var ref = ""
        var origin = ""
        var ck = ""
        for (k, v) in headers {
            let trimmed = v.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            switch k.lowercased() {
            case "user-agent": ua = trimmed
            case "referer", "referrer": ref = trimmed
            case "origin": origin = trimmed
            case "cookie": ck = trimmed
            default: break
            }
        }
        if origin.isEmpty && !ref.isEmpty {
            origin = Self.originOf(ref)
        }
        return Self.proxyLink(
            proxyBase: base,
            targetUrl: target,
            ua: ua.isEmpty ? Self.defaultUserAgent : ua,
            ref: ref,
            origin: origin,
            baseHost: Self.hostOf(target),
            ck: ck
        )
    }

    private func handleConnection(_ conn: NWConnection) {
        conn.start(queue: connQueue)
        readRequest(conn: conn, buffer: Data())
    }

    private func readRequest(conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, isComplete, error in
            guard let self = self else {
                conn.cancel()
                return
            }
            if error != nil {
                conn.cancel()
                return
            }
            var acc = buffer
            if let chunk = data, !chunk.isEmpty {
                acc.append(chunk)
            }
            if let headerRange = acc.range(of: Self.headerEndMarker) {
                let headerData = acc.subdata(in: 0..<headerRange.lowerBound)
                self.dispatchHttpRequest(conn: conn, headerData: headerData)
                return
            }
            if acc.count >= Self.maxRequestHeaderBytes {
                Self.sendJsonAndClose(conn: conn, status: 431, json: "{\"error\":\"headers too large\"}")
                return
            }
            if isComplete {
                conn.cancel()
                return
            }
            self.readRequest(conn: conn, buffer: acc)
        }
    }

    private func dispatchHttpRequest(conn: NWConnection, headerData: Data) {
        guard let rawText = String(data: headerData, encoding: .utf8) ?? String(data: headerData, encoding: .isoLatin1) else {
            Self.sendJsonAndClose(conn: conn, status: 400, json: "{\"error\":\"bad request\"}")
            return
        }
        let lines = rawText.components(separatedBy: "\r\n")
        guard let reqLine = lines.first else {
            Self.sendJsonAndClose(conn: conn, status: 400, json: "{\"error\":\"empty request\"}")
            return
        }
        let parts = reqLine.split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count >= 2 else {
            Self.sendJsonAndClose(conn: conn, status: 400, json: "{\"error\":\"malformed request line\"}")
            return
        }
        let method = String(parts[0]).uppercased()
        let rawTarget = String(parts[1])

        var reqHeaders: [String: String] = [:]
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                if !key.isEmpty {
                    reqHeaders[key] = val
                }
            }
        }

        if method == "OPTIONS" {
            Self.sendOptionsAndClose(conn: conn)
            return
        }

        guard let comps = URLComponents(string: "http://127.0.0.1" + rawTarget) else {
            Self.sendJsonAndClose(conn: conn, status: 400, json: "{\"error\":\"invalid path\"}")
            return
        }
        let path = comps.path
        if path == "/api/health" {
            Self.sendJsonAndClose(conn: conn, status: 200, json: "{\"ok\":true,\"proxy\":true,\"platform\":\"ios\"}")
            return
        }
        if path != "/api/proxy" && path != "/api/fetch" {
            Self.sendJsonAndClose(conn: conn, status: 404, json: "{\"error\":\"not found\"}")
            return
        }
        if method != "GET" && method != "HEAD" {
            Self.sendJsonAndClose(conn: conn, status: 405, json: "{\"error\":\"method not allowed\"}")
            return
        }

        var query: [String: String] = [:]
        for item in comps.queryItems ?? [] {
            query[item.name] = item.value ?? ""
        }
        let targetRaw = (query["url"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let targetUrl = URL(string: targetRaw), Self.isAllowedUpstreamUrl(targetUrl) else {
            Self.sendJsonAndClose(conn: conn, status: 400, json: "{\"error\":\"invalid upstream url\"}")
            return
        }

        let ua = (query["ua"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let ref = (query["ref"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawOrigin = (query["origin"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let origin = rawOrigin.isEmpty ? Self.originOf(ref) : rawOrigin
        let ck = (query["ck"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let clientRange = reqHeaders["range"] ?? ""
        let proxyBase = baseUrl
        guard !proxyBase.isEmpty else {
            Self.sendJsonAndClose(conn: conn, status: 503, json: "{\"error\":\"proxy starting\"}")
            return
        }

        stateLock.lock()
        let session = urlSession
        stateLock.unlock()
        guard let activeSession = session else {
            Self.sendJsonAndClose(conn: conn, status: 503, json: "{\"error\":\"proxy stopped\"}")
            return
        }

        let params = ProxyParams(
            method: method,
            targetUrl: targetRaw,
            proxyBase: proxyBase,
            ua: ua.isEmpty ? Self.defaultUserAgent : ua,
            ref: ref,
            origin: origin,
            ck: ck,
            clientRange: clientRange
        )

        var upstreamReq = URLRequest(url: targetUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        upstreamReq.httpMethod = method
        upstreamReq.httpShouldHandleCookies = false
        Self.applyHeaders(
            to: &upstreamReq,
            ua: params.ua,
            ref: params.ref,
            origin: params.origin,
            ck: params.ck,
            range: params.clientRange
        )

        let task = activeSession.dataTask(with: upstreamReq)
        let ctx = StreamContext(conn: conn, params: params)
        ctx.task = task
        sessionDelegate.register(ctx, for: task.taskIdentifier)

        conn.stateUpdateHandler = { [weak task] state in
            switch state {
            case .cancelled, .failed(_):
                task?.cancel()
            default:
                break
            }
        }
        task.resume()
    }

    fileprivate static func applyHeaders(
        to req: inout URLRequest,
        ua: String,
        ref: String,
        origin: String,
        ck: String,
        range: String
    ) {
        req.setValue(sanitizeHeader(ua.isEmpty ? defaultUserAgent : ua), forHTTPHeaderField: "User-Agent")
        req.setValue("*/*", forHTTPHeaderField: "Accept")
        if !ref.isEmpty { req.setValue(sanitizeHeader(ref), forHTTPHeaderField: "Referer") }
        if !origin.isEmpty { req.setValue(sanitizeHeader(origin), forHTTPHeaderField: "Origin") }
        if !ck.isEmpty { req.setValue(sanitizeHeader(ck), forHTTPHeaderField: "Cookie") }
        if !range.isEmpty { req.setValue(sanitizeHeader(range), forHTTPHeaderField: "Range") }
    }

    fileprivate static func isAllowedUpstreamUrl(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return false }
        guard var host = url.host?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !host.isEmpty else { return false }
        if host.hasPrefix("[") && host.hasSuffix("]") && host.count >= 2 {
            host = String(host.dropFirst().dropLast())
        }
        if let pctIdx = host.firstIndex(of: "%") {
            host = String(host[..<pctIdx])
        }
        while host.hasSuffix(".") {
            host = String(host.dropLast())
        }
        if host.isEmpty { return false }
        if host == "localhost" || host.hasSuffix(".localhost") || host == "::1" || host == "::" || host == "0:0:0:0:0:0:0:1" || host == "0.0.0.0" {
            return false
        }
        if host == "metadata.google.internal" || host == "metadata.goog" || host == "fd00:ec2::254" {
            return false
        }
        if host.hasPrefix("127.") || host.hasPrefix("::ffff:127.") || host.hasPrefix("169.254.") || host.hasPrefix("::ffff:169.254.") || host.hasPrefix("fe80:") {
            return false
        }
        return true
    }

    fileprivate static func startsWithExtM3u(_ data: Data) -> Bool {
        let prefixCount = min(data.count, 128)
        guard prefixCount >= 7, let text = String(data: data.prefix(prefixCount), encoding: .utf8) else { return false }
        let cleaned = text.hasPrefix("\u{FEFF}") ? String(text.dropFirst()) : text
        return cleaned.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("#EXTM3U")
    }

    fileprivate static func looksLikeM3u8(lowerUrl: String, lowerContentType: String) -> Bool {
        return lowerUrl.contains(".m3u8") || lowerUrl.contains("mpegurl") || lowerContentType.contains("mpegurl")
    }

    static func rewriteM3u8(
        text: String,
        baseUrl: String,
        proxyBase: String,
        ua: String,
        ref: String,
        origin: String,
        ck: String
    ) -> String {
        let baseHost = hostOf(baseUrl)
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false)
        var out: [String] = []
        out.reserveCapacity(lines.count)
        let uriRegex = try? NSRegularExpression(pattern: "URI=\"([^\"]+)\"", options: [])

        for rawLine in lines {
            let line = String(rawLine)
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                out.append("")
                continue
            }
            if trimmed.hasPrefix("#") {
                if let regex = uriRegex, line.contains("URI=\"") {
                    let nsLine = line as NSString
                    let matches = regex.matches(in: line, options: [], range: NSRange(location: 0, length: nsLine.length))
                    if !matches.isEmpty {
                        var rewritten = ""
                        var cursor = 0
                        for m in matches where m.numberOfRanges >= 2 {
                            let fullRange = m.range(at: 0)
                            let uriRange = m.range(at: 1)
                            if fullRange.location > cursor {
                                rewritten += nsLine.substring(with: NSRange(location: cursor, length: fullRange.location - cursor))
                            }
                            let rawUri = nsLine.substring(with: uriRange)
                            let resolved = resolveRelative(rawUri, against: baseUrl)
                            let proxied = proxyLink(proxyBase: proxyBase, targetUrl: resolved, ua: ua, ref: ref, origin: origin, baseHost: baseHost, ck: ck)
                            rewritten += "URI=\"\(proxied)\""
                            cursor = fullRange.location + fullRange.length
                        }
                        if cursor < nsLine.length {
                            rewritten += nsLine.substring(from: cursor)
                        }
                        out.append(rewritten)
                        continue
                    }
                }
                out.append(line)
                continue
            }
            if trimmed.hasPrefix(proxyBase + "/api/proxy") || trimmed.hasPrefix("/api/proxy") {
                out.append(line)
                continue
            }
            let resolved = resolveRelative(trimmed, against: baseUrl)
            out.append(proxyLink(proxyBase: proxyBase, targetUrl: resolved, ua: ua, ref: ref, origin: origin, baseHost: baseHost, ck: ck))
        }
        return out.joined(separator: "\n") + "\n"
    }

    private static func resolveRelative(_ rel: String, against base: String) -> String {
        if rel.hasPrefix("http://") || rel.hasPrefix("https://") { return rel }
        guard let baseUrl = URL(string: base),
              let abs = URL(string: rel, relativeTo: baseUrl)?.absoluteURL else {
            return rel
        }
        return abs.absoluteString
    }

    private static func proxyLink(
        proxyBase: String,
        targetUrl: String,
        ua: String,
        ref: String,
        origin: String,
        baseHost: String,
        ck: String
    ) -> String {
        let cookie = sameHostCookie(targetUrl: targetUrl, baseHost: baseHost, ck: ck)
        var s = "\(proxyBase)/api/proxy?url=\(encodeQueryValue(targetUrl))"
        if !ua.isEmpty { s += "&ua=\(encodeQueryValue(ua))" }
        if !ref.isEmpty { s += "&ref=\(encodeQueryValue(ref))" }
        if !origin.isEmpty { s += "&origin=\(encodeQueryValue(origin))" }
        if !cookie.isEmpty { s += "&ck=\(encodeQueryValue(cookie))" }
        return s
    }

    private static func encodeQueryValue(_ s: String) -> String {
        return s.addingPercentEncoding(withAllowedCharacters: queryValueAllowed) ?? s
    }

    fileprivate static func hostOf(_ rawUrl: String) -> String {
        return URL(string: rawUrl)?.host?.lowercased() ?? ""
    }

    private static func originOf(_ rawUrl: String) -> String {
        guard let u = URL(string: rawUrl), let scheme = u.scheme, let host = u.host else { return "" }
        if let port = u.port { return "\(scheme)://\(host):\(port)" }
        return "\(scheme)://\(host)"
    }

    fileprivate static func sameHostCookie(targetUrl: String, baseHost: String, ck: String) -> String {
        if ck.isEmpty || baseHost.isEmpty { return "" }
        let h = hostOf(targetUrl)
        return (!h.isEmpty && h == baseHost) ? ck : ""
    }

    private static func sanitizeHeader(_ val: String) -> String {
        return val.replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func reasonPhrase(_ status: Int) -> String {
        switch status {
        case 200: return "OK"
        case 204: return "No Content"
        case 206: return "Partial Content"
        case 400: return "Bad Request"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 431: return "Request Header Fields Too Large"
        case 502: return "Bad Gateway"
        case 503: return "Service Unavailable"
        default: return "OK"
        }
    }

    private static let corsHeaders =
        "Access-Control-Allow-Origin: *\r\n"
        + "Access-Control-Allow-Private-Network: true\r\n"
        + "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n"
        + "Access-Control-Allow-Headers: *\r\n"
        + "Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n"

    fileprivate static func buildStreamResponseHeaders(
        status: Int,
        contentType: String,
        contentRange: String,
        acceptRanges: String,
        contentLength: Int64
    ) -> Data {
        var hdr = "HTTP/1.1 \(status) \(reasonPhrase(status))\r\n"
        hdr += corsHeaders
        hdr += "Connection: close\r\n"
        if !contentType.isEmpty { hdr += "Content-Type: \(sanitizeHeader(contentType))\r\n" }
        if !contentRange.isEmpty { hdr += "Content-Range: \(sanitizeHeader(contentRange))\r\n" }
        hdr += "Accept-Ranges: \(acceptRanges.isEmpty ? "bytes" : sanitizeHeader(acceptRanges))\r\n"
        hdr += "Cache-Control: \(status >= 400 ? "no-store" : "private, max-age=300")\r\n"
        if contentLength >= 0 { hdr += "Content-Length: \(contentLength)\r\n" }
        hdr += "\r\n"
        return Data(hdr.utf8)
    }

    private static func sendOptionsAndClose(conn: NWConnection) {
        let hdr = "HTTP/1.1 204 No Content\r\n"
            + corsHeaders
            + "Access-Control-Max-Age: 86400\r\n"
            + "Connection: close\r\n\r\n"
        conn.send(content: Data(hdr.utf8), contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
            conn.cancel()
        })
    }

    fileprivate static func sendJsonAndClose(conn: NWConnection, status: Int, json: String) {
        sendPayloadAndClose(
            conn: conn,
            method: "GET",
            status: status,
            contentType: "application/json; charset=utf-8",
            cacheControl: "no-store",
            body: Data(json.utf8)
        )
    }

    fileprivate static func sendPayloadAndClose(
        conn: NWConnection,
        method: String,
        status: Int,
        contentType: String,
        cacheControl: String,
        body: Data
    ) {
        var hdr = "HTTP/1.1 \(status) \(reasonPhrase(status))\r\n"
        hdr += corsHeaders
        hdr += "Content-Type: \(sanitizeHeader(contentType))\r\n"
        hdr += "Cache-Control: \(sanitizeHeader(cacheControl))\r\n"
        hdr += "Accept-Ranges: none\r\n"
        hdr += "Content-Length: \(body.count)\r\n"
        hdr += "Connection: close\r\n\r\n"
        var packet = Data(hdr.utf8)
        if method != "HEAD" && !body.isEmpty {
            packet.append(body)
        }
        conn.send(content: packet, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
            conn.cancel()
        })
    }

    fileprivate static func jsonEscape(_ raw: String) -> String {
        let escaped = raw
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
            .replacingOccurrences(of: "\n", with: "\\n")
            .replacingOccurrences(of: "\r", with: "")
        return "\"\(escaped)\""
    }
}
