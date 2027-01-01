import Foundation
import Darwin
import Network
import UIKit

/// Lightweight on-device loopback HTTP/HLS proxy for easyPLAY iOS & iPadOS.
/// Binds an ephemeral port strictly on 127.0.0.1 via Network.framework (NWListener),
/// injects custom Referer/Origin/User-Agent/Cookie headers, rewrites HLS .m3u8
/// playlists (including EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA URI attributes), caches
/// rewritten VOD manifests, and streams binary segments & RFC 7233 Range responses
/// with NWConnection backpressure.
final class LocalIosProxy {
    private static let defaultUserAgent =
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
    private static let maxRequestHeaderBytes = 32 * 1024
    fileprivate static let maxManifestBytes = 4 * 1024 * 1024
    fileprivate static let highWaterMarkBytes = 2 * 1024 * 1024
    fileprivate static let lowWaterMarkBytes = 512 * 1024
    private static let maxActiveConnections = 64
    private static let headerReadTimeoutSeconds: TimeInterval = 10.0
    private static let manifestCacheMaxEntries = 48
    private static let manifestCacheTtlSeconds: TimeInterval = 120.0
    private static let segCacheMaxEntries = 20
    private static let segCacheMaxBytes = 56 * 1024 * 1024
    private static let segMaxSingleBytes = 24 * 1024 * 1024
    private static let segCacheTtlSeconds: TimeInterval = 150.0
    private static let rangeHeadCacheMaxEntries = 6
    private static let rangeHeadCacheMaxBytes = 4 * 1024 * 1024
    private static let rangeHeadCacheTtlSeconds: TimeInterval = 90.0
    private static let rangeHeadChunkBytes = 524_288
    private static let maxNextSegEntries = 1024
    private static let headerEndMarker = Data([0x0D, 0x0A, 0x0D, 0x0A])
    private static let uriRegex: NSRegularExpression? = try? NSRegularExpression(pattern: "URI=\"([^\"]+)\"", options: [])
    private static let resRegex: NSRegularExpression? = try? NSRegularExpression(pattern: "RESOLUTION\\s*=\\s*\"?(\\d+)\\s*[xX]\\s*(\\d+)\"?", options: [.caseInsensitive])
    private static let bwRegex: NSRegularExpression? = try? NSRegularExpression(pattern: "(?<![A-Z0-9_-])BANDWIDTH\\s*=\\s*(\\d+)", options: [.caseInsensitive])
    private static let avgBwRegex: NSRegularExpression? = try? NSRegularExpression(pattern: "AVERAGE-BANDWIDTH\\s*=\\s*(\\d+)", options: [.caseInsensitive])
    private static let codecsRegex: NSRegularExpression? = try? NSRegularExpression(pattern: "CODECS\\s*=\\s*\"([^\"]+)\"", options: [.caseInsensitive])
    private static let modernCodecRegex: NSRegularExpression? = try? NSRegularExpression(pattern: "hev1|hvc1|av01|vp09", options: [.caseInsensitive])
    private static let audioGroupRegex: NSRegularExpression? = try? NSRegularExpression(pattern: "AUDIO\\s*=\\s*\"([^\"]+)\"", options: [.caseInsensitive])
    private static let groupIdRegex: NSRegularExpression? = try? NSRegularExpression(pattern: "GROUP-ID\\s*=\\s*\"([^\"]+)\"", options: [.caseInsensitive])
    private static let queryValueAllowed: CharacterSet = {
        var cs = CharacterSet.alphanumerics
        cs.insert(charactersIn: "-._~")
        return cs
    }()
    private static let portLock = NSLock()
    private static var _activeListenPort: UInt16 = 0
    fileprivate static var activeListenPort: UInt16 {
        get {
            portLock.lock()
            let p = _activeListenPort
            portLock.unlock()
            return p
        }
        set {
            portLock.lock()
            _activeListenPort = newValue
            portLock.unlock()
        }
    }

    fileprivate struct ManifestCacheEntry {
        let status: Int
        let contentType: String
        let body: Data
        let at: TimeInterval
        let finalUrl: String
        let isMaster: Bool
    }

    private struct RangeHeadEntry {
        let contentType: String
        let body: Data
        let totalSize: Int64
        let at: TimeInterval
    }

    private struct MasterCacheEntry {
        let text: String
        let at: TimeInterval
    }

    private struct SegCacheEntry {
        let contentType: String
        let body: Data
        let at: TimeInterval
    }

    private struct BoundedLruCache<Value> {
        let maxEntries: Int
        let maxTotalBytes: Int?
        let ttlSeconds: TimeInterval
        let sizeOf: (Value) -> Int
        let timestampOf: (Value) -> TimeInterval
        private var map: [String: Value] = [:]
        private var order: [String] = []
        private var totalBytes: Int = 0

        init(
            maxEntries: Int,
            maxTotalBytes: Int?,
            ttlSeconds: TimeInterval,
            sizeOf: @escaping (Value) -> Int,
            timestampOf: @escaping (Value) -> TimeInterval
        ) {
            self.maxEntries = maxEntries
            self.maxTotalBytes = maxTotalBytes
            self.ttlSeconds = ttlSeconds
            self.sizeOf = sizeOf
            self.timestampOf = timestampOf
        }

        mutating func get(_ key: String, now: TimeInterval) -> Value? {
            guard let entry = map[key] else { return nil }
            if now - timestampOf(entry) >= ttlSeconds {
                map.removeValue(forKey: key)
                order.removeAll { $0 == key }
                if maxTotalBytes != nil { totalBytes = max(0, totalBytes - sizeOf(entry)) }
                return nil
            }
            if let idx = order.firstIndex(of: key) {
                order.remove(at: idx)
                order.append(key)
            }
            return entry
        }

        mutating func put(_ key: String, value: Value) {
            let newSize = sizeOf(value)
            if let maxBytes = maxTotalBytes, newSize > maxBytes { return }
            if let prev = map.removeValue(forKey: key) {
                if maxTotalBytes != nil { totalBytes = max(0, totalBytes - sizeOf(prev)) }
                order.removeAll { $0 == key }
            }
            while order.count >= maxEntries || (maxTotalBytes != nil && totalBytes + newSize > maxTotalBytes!) {
                guard !order.isEmpty else { break }
                let eldest = order.removeFirst()
                if let old = map.removeValue(forKey: eldest), maxTotalBytes != nil {
                    totalBytes = max(0, totalBytes - sizeOf(old))
                }
            }
            map[key] = value
            order.append(key)
            if maxTotalBytes != nil { totalBytes += newSize }
        }

        mutating func removeAll() {
            map.removeAll()
            order.removeAll()
            totalBytes = 0
        }
    }

    @inline(__always)
    private static func locked<T>(_ lock: NSLock, _ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    private struct NextSegSpec {
        let url: String
        let ua: String
        let ref: String
        let origin: String
        let ck: String
    }

    fileprivate struct ProxyParams {
        let method: String
        let targetUrl: String
        let proxyBase: String
        let ua: String
        let ref: String
        let origin: String
        let ck: String
        let clientRange: String
        let isFetchRoute: Bool
        let allowPublicCors: Bool
        let trustedLocalOrigin: String?
        let manifestCacheKey: String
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
        var sawHttps: Bool
        var redirectCount: Int = 0
        var pendingSendBytes: Int = 0
        var taskSuspended: Bool = false
        var buffer = Data()
        weak var task: URLSessionDataTask?

        init(conn: NWConnection, params: ProxyParams) {
            self.conn = conn
            self.params = params
            self.finalUrl = params.targetUrl
            self.sawHttps = params.targetUrl.lowercased().hasPrefix("https://")
        }
    }

    private final class SessionDelegate: NSObject, URLSessionDataDelegate {
        private let lock = NSLock()
        private var contexts: [Int: StreamContext] = [:]
        weak var owner: LocalIosProxy?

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
                ctx.lock.lock()
                let wasSuspended = ctx.taskSuspended
                ctx.taskSuspended = false
                ctx.closed = true
                ctx.lock.unlock()
                if wasSuspended {
                    ctx.task?.resume()
                }
                ctx.task?.cancel()
                ctx.conn.cancel()
            }
        }

        private func sendWithBackpressureLocked(ctx: StreamContext, dataTask: URLSessionDataTask, payload: Data) -> Bool {
            if ctx.closed {
                return false
            }
            let chunkLen = payload.count
            var shouldSuspend = false
            ctx.pendingSendBytes += chunkLen
            if !ctx.taskSuspended && ctx.pendingSendBytes >= LocalIosProxy.highWaterMarkBytes {
                ctx.taskSuspended = true
                shouldSuspend = true
            }
            ctx.conn.send(content: payload, completion: .contentProcessed { [weak ctx, weak dataTask] error in
                guard let ctx = ctx else { return }
                if error != nil {
                    ctx.lock.lock()
                    let wasSuspended = ctx.taskSuspended
                    ctx.taskSuspended = false
                    ctx.closed = true
                    ctx.lock.unlock()
                    if wasSuspended {
                        dataTask?.resume()
                    }
                    dataTask?.cancel()
                    return
                }
                var shouldResume = false
                ctx.lock.lock()
                ctx.pendingSendBytes = max(0, ctx.pendingSendBytes - chunkLen)
                if ctx.taskSuspended && !ctx.closed && ctx.pendingSendBytes < LocalIosProxy.lowWaterMarkBytes {
                    ctx.taskSuspended = false
                    shouldResume = true
                }
                ctx.lock.unlock()
                if shouldResume {
                    dataTask?.resume()
                }
            })
            return shouldSuspend
        }

        private func sendWithBackpressure(ctx: StreamContext, dataTask: URLSessionDataTask, payload: Data) {
            ctx.lock.lock()
            let shouldSuspend = sendWithBackpressureLocked(ctx: ctx, dataTask: dataTask, payload: payload)
            if shouldSuspend {
                dataTask.suspend()
            }
            ctx.lock.unlock()
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            let listenPort = owner?.port ?? LocalIosProxy.activeListenPort
            guard let ctx = context(for: task.taskIdentifier),
                  let nextUrl = request.url,
                  LocalIosProxy.isAllowedUpstreamUrl(nextUrl, listenPort: listenPort) else {
                completionHandler(nil)
                return
            }
            ctx.lock.lock()
            ctx.redirectCount += 1
            let hopCount = ctx.redirectCount
            let fromHttps = ctx.sawHttps
                || (response.url?.scheme?.lowercased() == "https")
                || (task.currentRequest?.url?.scheme?.lowercased() == "https")
            if fromHttps { ctx.sawHttps = true }
            ctx.lock.unlock()
            if hopCount > 6 {
                completionHandler(nil)
                return
            }
            let downgraded = fromHttps && nextUrl.scheme?.lowercased() == "http"
            let nextCookie = downgraded ? "" : LocalIosProxy.sameHostCookie(
                targetUrl: nextUrl.absoluteString,
                baseHost: LocalIosProxy.hostOf(ctx.params.targetUrl),
                ck: ctx.params.ck
            )
            var redirected = URLRequest(url: nextUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
            redirected.httpMethod = ctx.params.method
            redirected.httpShouldHandleCookies = false
            LocalIosProxy.applyHeaders(
                to: &redirected,
                ua: ctx.params.ua,
                ref: ctx.params.ref,
                origin: ctx.params.origin,
                ck: nextCookie,
                range: ctx.params.clientRange,
                acceptIdentity: !ctx.params.clientRange.isEmpty
                    || (!ctx.params.isFetchRoute && !LocalIosProxy.looksLikeM3u8(lowerUrl: nextUrl.absoluteString.lowercased(), lowerContentType: ""))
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
            let rawAranges = http.value(forHTTPHeaderField: "Accept-Ranges") ?? ""
            let contentEncoding = (http.value(forHTTPHeaderField: "Content-Encoding") ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
            let isCompressed = !contentEncoding.isEmpty && contentEncoding != "identity"
            let effectiveContentLength: Int64 = isCompressed ? -1 : http.expectedContentLength
            let aranges = LocalIosProxy.resolveAcceptRanges(
                status: status,
                clientRange: ctx.params.clientRange,
                upstreamAcceptRanges: rawAranges,
                contentRange: crange,
                contentLength: effectiveContentLength
            )
            let finalUrl = http.url?.absoluteString ?? ctx.params.targetUrl
            let lowerUrl = finalUrl.lowercased()
            let lowerCt = ctype.lowercased()
            let looksM3u8 = LocalIosProxy.looksLikeM3u8(lowerUrl: lowerUrl, lowerContentType: lowerCt)
            let canPeek = !ctx.params.isFetchRoute && ctx.params.method == "GET" && status < 400 && ctx.params.clientRange.isEmpty
                && (looksM3u8 || lowerCt.contains("text/plain") || lowerCt.contains("octet-stream") || lowerCt.isEmpty)

            ctx.lock.lock()
            ctx.status = status
            ctx.contentType = ctype
            ctx.contentRange = crange
            ctx.acceptRanges = aranges
            ctx.contentLength = effectiveContentLength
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
                    contentLength: effectiveContentLength,
                    allowPublicCors: ctx.params.allowPublicCors,
                    trustedOrigin: ctx.params.trustedLocalOrigin
                )
                sendWithBackpressure(ctx: ctx, dataTask: dataTask, payload: headerData)
            }
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            guard let ctx = context(for: dataTask.taskIdentifier), !data.isEmpty else { return }

            var shouldSuspend = false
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
                            contentLength: ctx.contentLength,
                            allowPublicCors: ctx.params.allowPublicCors,
                            trustedOrigin: ctx.params.trustedLocalOrigin
                        )
                        packet.append(ctx.buffer)
                        ctx.buffer.removeAll(keepingCapacity: false)
                        shouldSuspend = sendWithBackpressureLocked(ctx: ctx, dataTask: dataTask, payload: packet)
                    }
                }
            } else if ctx.bufferingManifest {
                ctx.buffer.append(data)
                if ctx.buffer.count > LocalIosProxy.maxManifestBytes {
                    overflowError = true
                    ctx.closed = true
                }
            } else {
                shouldSuspend = sendWithBackpressureLocked(ctx: ctx, dataTask: dataTask, payload: data)
            }
            if shouldSuspend {
                dataTask.suspend()
            }
            ctx.lock.unlock()

            if overflowError {
                dataTask.cancel()
                LocalIosProxy.sendJsonAndClose(
                    conn: ctx.conn,
                    status: 502,
                    json: "{\"error\":\"manifest too large\"}",
                    allowPublicCors: ctx.params.allowPublicCors,
                    trustedOrigin: ctx.params.trustedLocalOrigin
                )
                return
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            guard let ctx = remove(taskId: task.taskIdentifier) else { return }

            ctx.lock.lock()
            if ctx.closed {
                ctx.taskSuspended = false
                ctx.lock.unlock()
                return
            }
            let headersAlreadySent = ctx.headersSent
            let buffered = ctx.buffer
            let isM3u8 = !ctx.params.isFetchRoute && (ctx.bufferingManifest
                || (!ctx.decided && (LocalIosProxy.startsWithExtM3u(buffered)
                    || LocalIosProxy.looksLikeM3u8(lowerUrl: ctx.finalUrl.lowercased(), lowerContentType: ctx.contentType.lowercased()))))
            ctx.closed = true
            ctx.taskSuspended = false
            ctx.buffer.removeAll(keepingCapacity: false)
            if error == nil && headersAlreadySent {
                ctx.conn.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                    ctx.conn.cancel()
                })
                ctx.lock.unlock()
                return
            }
            ctx.lock.unlock()

            if let err = error {
                if !headersAlreadySent {
                    let msg = LocalIosProxy.jsonEscape(err.localizedDescription)
                    LocalIosProxy.sendJsonAndClose(
                        conn: ctx.conn,
                        status: 502,
                        json: "{\"error\":\(msg)}",
                        allowPublicCors: ctx.params.allowPublicCors,
                        trustedOrigin: ctx.params.trustedLocalOrigin
                    )
                } else {
                    ctx.conn.cancel()
                }
                return
            }

            if headersAlreadySent {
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
                let contentType = "application/vnd.apple.mpegurl; charset=utf-8"
                let isMaster = rawText.contains("#EXT-X-STREAM-INF")
                let isGet = (ctx.params.method == "GET" && ctx.params.clientRange.isEmpty)
                if isGet && LocalIosProxy.isCacheableM3u8(rawText) {
                    owner?.putManifestCache(
                        key: ctx.params.manifestCacheKey,
                        status: ctx.status,
                        contentType: contentType,
                        body: body,
                        finalUrl: ctx.finalUrl,
                        isMaster: isMaster
                    )
                }
                if isGet && isMaster {
                    owner?.recordMasterM3u8(targetUrl: ctx.params.targetUrl, finalUrl: ctx.finalUrl, text: rewritten)
                }
                LocalIosProxy.sendPayloadAndClose(
                    conn: ctx.conn,
                    method: ctx.params.method,
                    status: ctx.status,
                    contentType: contentType,
                    cacheControl: "no-store",
                    body: body,
                    allowPublicCors: ctx.params.allowPublicCors,
                    trustedOrigin: ctx.params.trustedLocalOrigin
                )
                if isGet && isMaster {
                    owner?.notifyMasterM3u8Async(targetUrl: ctx.params.targetUrl, finalUrl: ctx.finalUrl, text: rewritten)
                }
                if isGet && LocalIosProxy.isCacheableM3u8(rawText) {
                    owner?.scheduleOnRewrittenM3u8(rawText: rawText, finalUrl: ctx.finalUrl, params: ctx.params)
                }
                return
            }

            LocalIosProxy.sendPayloadAndClose(
                conn: ctx.conn,
                method: ctx.params.method,
                status: ctx.status,
                contentType: ctx.contentType.isEmpty ? "application/octet-stream" : ctx.contentType,
                cacheControl: ctx.status >= 400 ? "no-store" : "private, max-age=300",
                body: buffered,
                allowPublicCors: ctx.params.allowPublicCors,
                trustedOrigin: ctx.params.trustedLocalOrigin
            )
        }
    }

    private final class PrefetchDelegate: NSObject, URLSessionDataDelegate {
        typealias Completion = (Data?, HTTPURLResponse?, Error?) -> Void

        private struct TaskState {
            var hops: Int = 0
            var sawHttps: Bool
            let baseHost: String
            let ua: String
            let ref: String
            let origin: String
            let ck: String
            let acceptIdentity: Bool
            let maxBytes: Int
            let acceptStatus: (Int) -> Bool
            var response: HTTPURLResponse?
            var buffer: Data
            var overflow: Bool = false
            let completion: Completion
        }

        private let lock = NSLock()
        private var states: [Int: TaskState] = [:]
        weak var owner: LocalIosProxy?

        func register(
            taskId: Int,
            targetUrl: String,
            ua: String,
            ref: String,
            origin: String,
            ck: String,
            acceptIdentity: Bool,
            maxBytes: Int,
            acceptStatus: @escaping (Int) -> Bool,
            completion: @escaping Completion
        ) {
            let st = TaskState(
                hops: 0,
                sawHttps: targetUrl.lowercased().hasPrefix("https://"),
                baseHost: LocalIosProxy.hostOf(targetUrl),
                ua: ua,
                ref: ref,
                origin: origin,
                ck: ck,
                acceptIdentity: acceptIdentity,
                maxBytes: maxBytes,
                acceptStatus: acceptStatus,
                response: nil,
                buffer: Data(),
                overflow: false,
                completion: completion
            )
            lock.lock()
            states[taskId] = st
            lock.unlock()
        }

        func removeAll() {
            lock.lock()
            let pending = Array(states.values)
            states.removeAll()
            lock.unlock()
            let cancelErr = NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled, userInfo: nil)
            for st in pending {
                st.completion(nil, nil, cancelErr)
            }
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            let listenPort = owner?.port ?? LocalIosProxy.activeListenPort
            guard let nextUrl = request.url,
                  LocalIosProxy.isAllowedUpstreamUrl(nextUrl, listenPort: listenPort) else {
                completionHandler(nil)
                return
            }
            let taskId = task.taskIdentifier
            lock.lock()
            guard var st = states[taskId] else {
                lock.unlock()
                completionHandler(nil)
                return
            }
            st.hops += 1
            let fromHttps = st.sawHttps
                || (response.url?.scheme?.lowercased() == "https")
                || (task.currentRequest?.url?.scheme?.lowercased() == "https")
            if fromHttps { st.sawHttps = true }
            st.response = nil
            st.buffer.removeAll(keepingCapacity: false)
            let hopCount = st.hops
            states[taskId] = st
            lock.unlock()

            if hopCount > 6 {
                completionHandler(nil)
                return
            }
            let downgraded = fromHttps && nextUrl.scheme?.lowercased() == "http"
            let nextCookie = downgraded ? "" : LocalIosProxy.sameHostCookie(
                targetUrl: nextUrl.absoluteString,
                baseHost: st.baseHost,
                ck: st.ck
            )
            var redirected = URLRequest(
                url: nextUrl,
                cachePolicy: .reloadIgnoringLocalCacheData,
                timeoutInterval: request.timeoutInterval > 0 ? request.timeoutInterval : 10
            )
            redirected.httpMethod = task.originalRequest?.httpMethod ?? "GET"
            redirected.httpShouldHandleCookies = false
            LocalIosProxy.applyHeaders(
                to: &redirected,
                ua: st.ua,
                ref: st.ref,
                origin: st.origin,
                ck: nextCookie,
                range: "",
                acceptIdentity: st.acceptIdentity
            )
            completionHandler(redirected)
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            didReceive response: URLResponse,
            completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
        ) {
            guard let http = response as? HTTPURLResponse else {
                completionHandler(.cancel)
                return
            }
            let taskId = dataTask.taskIdentifier
            lock.lock()
            guard var st = states[taskId] else {
                lock.unlock()
                completionHandler(.cancel)
                return
            }
            let statusOk = st.acceptStatus(http.statusCode)
            let expectedLen = http.expectedContentLength
            let tooLarge = expectedLen > 0 && expectedLen > Int64(st.maxBytes)
            if !statusOk || tooLarge {
                st.overflow = tooLarge
                st.buffer.removeAll(keepingCapacity: false)
                states[taskId] = st
                lock.unlock()
                completionHandler(.cancel)
                return
            }
            st.response = http
            st.buffer.removeAll(keepingCapacity: true)
            states[taskId] = st
            lock.unlock()
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            guard !data.isEmpty else { return }
            let taskId = dataTask.taskIdentifier
            var overflow = false
            lock.lock()
            if var st = states[taskId] {
                if st.overflow || st.buffer.count + data.count > st.maxBytes {
                    st.overflow = true
                    st.buffer.removeAll(keepingCapacity: false)
                    overflow = true
                } else {
                    st.buffer.append(data)
                }
                states[taskId] = st
            }
            lock.unlock()
            if overflow {
                dataTask.cancel()
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            let taskId = task.taskIdentifier
            lock.lock()
            guard let st = states.removeValue(forKey: taskId) else {
                lock.unlock()
                return
            }
            lock.unlock()
            if error != nil || st.overflow {
                st.completion(nil, st.response, error)
            } else {
                st.completion(st.buffer, st.response, nil)
            }
        }
    }

    private let listenerQueue = DispatchQueue(label: "app.easyplay.ios-proxy.listener", qos: .userInitiated)
    private let connQueue = DispatchQueue(label: "app.easyplay.ios-proxy.conn", qos: .userInitiated, attributes: .concurrent)
    private let prefetchQueue = DispatchQueue(label: "app.easyplay.ios-proxy.prefetch", qos: .utility, attributes: .concurrent)
    private let stateLock = NSLock()
    private let manifestCacheLock = NSLock()
    private let segCacheLock = NSLock()
    private let masterCacheLock = NSLock()
    private let sessionDelegate = SessionDelegate()
    private let prefetchDelegate = PrefetchDelegate()
    private var urlSession: URLSession?
    private var prefetchSession: URLSession?
    private var listener: NWListener?
    private var listenerWaiting = false
    private var _port: UInt16 = 0
    private var lastBoundPort: UInt16 = 0
    private var startGeneration: UInt64 = 0
    private var onReadyCallback: ((UInt16) -> Void)?
    private var activeConnections: [ObjectIdentifier: NWConnection] = [:]
    private var memoryWarningObserver: NSObjectProtocol?
    var onMasterM3u8: ((_ targetUrl: String, _ finalUrl: String, _ text: String) -> Void)?
    private var manifestCache = BoundedLruCache<ManifestCacheEntry>(
        maxEntries: LocalIosProxy.manifestCacheMaxEntries,
        maxTotalBytes: 12 * 1024 * 1024,
        ttlSeconds: LocalIosProxy.manifestCacheTtlSeconds,
        sizeOf: { $0.body.count },
        timestampOf: { $0.at }
    )
    private var masterCache = BoundedLruCache<MasterCacheEntry>(
        maxEntries: 24,
        maxTotalBytes: 2 * 1024 * 1024,
        ttlSeconds: LocalIosProxy.manifestCacheTtlSeconds,
        sizeOf: { $0.text.utf8.count },
        timestampOf: { $0.at }
    )
    private var segCache = BoundedLruCache<SegCacheEntry>(
        maxEntries: LocalIosProxy.segCacheMaxEntries,
        maxTotalBytes: LocalIosProxy.segCacheMaxBytes,
        ttlSeconds: LocalIosProxy.segCacheTtlSeconds,
        sizeOf: { $0.body.count },
        timestampOf: { $0.at }
    )
    private var rangeHeadCache = BoundedLruCache<RangeHeadEntry>(
        maxEntries: LocalIosProxy.rangeHeadCacheMaxEntries,
        maxTotalBytes: LocalIosProxy.rangeHeadCacheMaxBytes,
        ttlSeconds: LocalIosProxy.rangeHeadCacheTtlSeconds,
        sizeOf: { $0.body.count },
        timestampOf: { $0.at }
    )
    private var nextSegMap: [String: NextSegSpec] = [:]
    private var nextSegOrder: [String] = []
    private var segInflight: [String: [(SegCacheEntry?) -> Void]] = [:]
    private var prewarmInflight: [String: [(ManifestCacheEntry?) -> Void]] = [:]
    private var rangeHeadInflight: [String: [(RangeHeadEntry?) -> Void]] = [:]

    init() {
        memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.handleMemoryWarning()
        }
    }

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
        var staleListener: NWListener?
        if let existing = listener {
            if !listenerWaiting {
                let currentPort = _port
                stateLock.unlock()
                if currentPort > 0 {
                    onReady?(currentPort)
                }
                return
            }
            staleListener = existing
            listener = nil
            listenerWaiting = false
            _port = 0
        }

        if urlSession == nil {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.httpMaximumConnectionsPerHost = 16
            cfg.timeoutIntervalForRequest = 20
            cfg.timeoutIntervalForResource = 86400
            cfg.httpShouldSetCookies = false
            cfg.httpCookieAcceptPolicy = .never
            cfg.urlCache = nil
            cfg.waitsForConnectivity = false
            let delegateQueue = OperationQueue()
            delegateQueue.name = "app.easyplay.ios-proxy.urlsession"
            delegateQueue.maxConcurrentOperationCount = 1
            sessionDelegate.owner = self
            urlSession = URLSession(configuration: cfg, delegate: sessionDelegate, delegateQueue: delegateQueue)
        }
        if prefetchSession == nil {
            let pcfg = URLSessionConfiguration.ephemeral
            pcfg.httpMaximumConnectionsPerHost = 12
            pcfg.timeoutIntervalForRequest = 10
            pcfg.timeoutIntervalForResource = 15
            pcfg.httpShouldSetCookies = false
            pcfg.httpCookieAcceptPolicy = .never
            pcfg.urlCache = nil
            pcfg.waitsForConnectivity = false
            let pQueue = OperationQueue()
            pQueue.name = "app.easyplay.ios-proxy.prefetch-session"
            pQueue.maxConcurrentOperationCount = 1
            prefetchDelegate.owner = self
            prefetchSession = URLSession(configuration: pcfg, delegate: prefetchDelegate, delegateQueue: pQueue)
        }

        startGeneration &+= 1
        let gen = startGeneration
        let preferredPort = lastBoundPort
        stateLock.unlock()

        staleListener?.stateUpdateHandler = nil
        staleListener?.newConnectionHandler = nil
        staleListener?.cancel()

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

        if !launchListener(
            preferredPort: preferredPort,
            allowFallbackToAny: preferredPort > 0,
            generation: gen,
            signalOnce: signalOnce
        ) {
            stateLock.lock()
            let activeSession = urlSession
            let activePrefetch = prefetchSession
            urlSession = nil
            prefetchSession = nil
            stateLock.unlock()
            activeSession?.invalidateAndCancel()
            activePrefetch?.invalidateAndCancel()
            return
        }

        // Avoid blocking the main UI thread on cold start; onReady callback pushes the bound port immediately.
        if !Thread.isMainThread {
            _ = sem.wait(timeout: .now() + .milliseconds(150))
        }
    }

    @discardableResult
    private func launchListener(
        preferredPort: UInt16,
        allowFallbackToAny: Bool,
        generation: UInt64,
        retryAttempt: Int = 0,
        signalOnce: @escaping () -> Void
    ) -> Bool {
        let tcpOpts = NWProtocolTCP.Options()
        tcpOpts.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcpOpts)
        params.allowLocalEndpointReuse = true
        let nwPort: NWEndpoint.Port = (preferredPort > 0 ? NWEndpoint.Port(rawValue: preferredPort) : nil) ?? .any
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: nwPort)

        guard let newListener = try? NWListener(using: params) else {
            if allowFallbackToAny {
                return launchListener(
                    preferredPort: 0,
                    allowFallbackToAny: false,
                    generation: generation,
                    retryAttempt: 0,
                    signalOnce: signalOnce
                )
            }
            signalOnce()
            return false
        }

        stateLock.lock()
        guard startGeneration == generation else {
            stateLock.unlock()
            newListener.cancel()
            signalOnce()
            return false
        }
        listener = newListener
        listenerWaiting = false
        stateLock.unlock()

        newListener.stateUpdateHandler = { [weak self, weak newListener] state in
            guard let self = self else { return }
            switch state {
            case .ready:
                let boundPort = newListener?.port?.rawValue ?? 0
                self.stateLock.lock()
                guard self.startGeneration == generation, self.listener === newListener else {
                    self.stateLock.unlock()
                    return
                }
                self.listenerWaiting = false
                self._port = boundPort
                if boundPort > 0 {
                    self.lastBoundPort = boundPort
                }
                let cb = self.onReadyCallback
                self.stateLock.unlock()
                Self.activeListenPort = boundPort
                signalOnce()
                if boundPort > 0 {
                    cb?(boundPort)
                }
            case .waiting(_):
                if allowFallbackToAny {
                    self.stateLock.lock()
                    let current = (self.startGeneration == generation && self.listener === newListener) ? self.listener : nil
                    if current != nil {
                        self.listener = nil
                        self.listenerWaiting = false
                        self._port = 0
                    }
                    self.stateLock.unlock()
                    if let current = current {
                        current.stateUpdateHandler = nil
                        current.newConnectionHandler = nil
                        current.cancel()
                        _ = self.launchListener(
                            preferredPort: 0,
                            allowFallbackToAny: false,
                            generation: generation,
                            retryAttempt: 0,
                            signalOnce: signalOnce
                        )
                    } else {
                        signalOnce()
                    }
                    return
                }
                self.stateLock.lock()
                guard self.startGeneration == generation, self.listener === newListener else {
                    self.stateLock.unlock()
                    signalOnce()
                    return
                }
                let prevPort = self._port
                let shouldRetry = retryAttempt < 3
                let retryListener = shouldRetry ? self.listener : nil
                if shouldRetry {
                    self.listener = nil
                    self.listenerWaiting = false
                } else {
                    self.listenerWaiting = true
                }
                self._port = 0
                self.stateLock.unlock()
                if Self.activeListenPort == prevPort {
                    Self.activeListenPort = 0
                }
                if shouldRetry {
                    retryListener?.stateUpdateHandler = nil
                    retryListener?.newConnectionHandler = nil
                    retryListener?.cancel()
                    self.listenerQueue.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                        guard let self = self else { return }
                        self.stateLock.lock()
                        let canStart = self.startGeneration == generation && self.listener == nil && self._port == 0
                        self.stateLock.unlock()
                        if canStart {
                            _ = self.launchListener(
                                preferredPort: 0,
                                allowFallbackToAny: false,
                                generation: generation,
                                retryAttempt: retryAttempt + 1,
                                signalOnce: signalOnce
                            )
                        } else {
                            signalOnce()
                        }
                    }
                    return
                }
                signalOnce()
            case .failed(_):
                if allowFallbackToAny {
                    self.stateLock.lock()
                    let current = (self.startGeneration == generation && self.listener === newListener) ? self.listener : nil
                    if current != nil {
                        self.listener = nil
                        self.listenerWaiting = false
                        self._port = 0
                    }
                    self.stateLock.unlock()
                    if let current = current {
                        current.stateUpdateHandler = nil
                        current.newConnectionHandler = nil
                        current.cancel()
                        _ = self.launchListener(
                            preferredPort: 0,
                            allowFallbackToAny: false,
                            generation: generation,
                            retryAttempt: 0,
                            signalOnce: signalOnce
                        )
                    } else {
                        signalOnce()
                    }
                    return
                }
                self.stateLock.lock()
                let prevPort = self._port
                let isCurrent = self.startGeneration == generation && self.listener === newListener
                let failedListener = (self.listener === newListener) ? self.listener : nil
                if failedListener != nil {
                    self.listener = nil
                    self.listenerWaiting = false
                }
                self._port = 0
                let shouldRetry = isCurrent && retryAttempt < 3
                self.stateLock.unlock()
                if Self.activeListenPort == prevPort {
                    Self.activeListenPort = 0
                }
                failedListener?.stateUpdateHandler = nil
                failedListener?.newConnectionHandler = nil
                failedListener?.cancel()
                if shouldRetry {
                    self.listenerQueue.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                        guard let self = self else { return }
                        self.stateLock.lock()
                        let canStart = self.startGeneration == generation && self.listener == nil && self._port == 0
                        self.stateLock.unlock()
                        if canStart {
                            _ = self.launchListener(
                                preferredPort: 0,
                                allowFallbackToAny: false,
                                generation: generation,
                                retryAttempt: retryAttempt + 1,
                                signalOnce: signalOnce
                            )
                        } else {
                            signalOnce()
                        }
                    }
                    return
                }
                signalOnce()
            case .cancelled:
                self.stateLock.lock()
                let prevPort = self._port
                if self.listener === newListener {
                    self.listener = nil
                    self.listenerWaiting = false
                }
                self._port = 0
                self.stateLock.unlock()
                if Self.activeListenPort == prevPort {
                    Self.activeListenPort = 0
                }
                signalOnce()
            default:
                break
            }
        }

        newListener.newConnectionHandler = { [weak self] conn in
            self?.handleConnection(conn)
        }
        newListener.start(queue: listenerQueue)
        return true
    }

    func stop() {
        stateLock.lock()
        startGeneration &+= 1
        let activeListener = listener
        let activeSession = urlSession
        let activePrefetch = prefetchSession
        let prevPort = _port
        let conns = Array(activeConnections.values)
        activeConnections.removeAll()
        listener = nil
        listenerWaiting = false
        urlSession = nil
        prefetchSession = nil
        _port = 0
        onReadyCallback = nil
        stateLock.unlock()

        if Self.activeListenPort == prevPort {
            Self.activeListenPort = 0
        }
        clearManifestCache()
        clearMasterCache()
        clearSegCache()
        activeListener?.stateUpdateHandler = nil
        activeListener?.newConnectionHandler = nil
        activeListener?.cancel()
        sessionDelegate.cancelAll()
        prefetchDelegate.removeAll()
        for conn in conns {
            conn.cancel()
        }
        activeSession?.invalidateAndCancel()
        activePrefetch?.invalidateAndCancel()
    }

    private func getManifestCache(key: String) -> ManifestCacheEntry? {
        let now = Date().timeIntervalSinceReferenceDate
        return Self.locked(manifestCacheLock) { manifestCache.get(key, now: now) }
    }

    @discardableResult
    fileprivate func putManifestCache(
        key: String,
        status: Int,
        contentType: String,
        body: Data,
        finalUrl: String,
        isMaster: Bool
    ) -> ManifestCacheEntry? {
        guard !key.isEmpty, !body.isEmpty, body.count <= Self.maxManifestBytes else { return nil }
        let now = Date().timeIntervalSinceReferenceDate
        let entry = ManifestCacheEntry(
            status: status,
            contentType: contentType,
            body: body,
            at: now,
            finalUrl: finalUrl,
            isMaster: isMaster
        )
        Self.locked(manifestCacheLock) { manifestCache.put(key, value: entry) }
        return entry
    }

    private func clearManifestCache() {
        Self.locked(manifestCacheLock) { manifestCache.removeAll() }
    }

    fileprivate func recordMasterM3u8(targetUrl: String, finalUrl: String, text: String) {
        guard text.contains("#EXT-X-STREAM-INF") else { return }
        let now = Date().timeIntervalSinceReferenceDate
        let entry = MasterCacheEntry(text: text, at: now)
        Self.locked(masterCacheLock) {
            if !targetUrl.isEmpty { masterCache.put(targetUrl, value: entry) }
            if !finalUrl.isEmpty && finalUrl != targetUrl { masterCache.put(finalUrl, value: entry) }
        }
    }

    func cachedMasterM3u8(forUrl rawUrl: String) -> String? {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let unwrapped = Self.unwrapProxiedTarget(trimmed, proxyBase: baseUrl)
        let now = Date().timeIntervalSinceReferenceDate
        return Self.locked(masterCacheLock) {
            masterCache.get(unwrapped, now: now)?.text ?? masterCache.get(trimmed, now: now)?.text
        }
    }

    private func clearMasterCache() {
        Self.locked(masterCacheLock) { masterCache.removeAll() }
    }

    fileprivate func notifyMasterM3u8Async(targetUrl: String, finalUrl: String, text: String) {
        guard let cb = onMasterM3u8, text.contains("#EXT-X-STREAM-INF") else { return }
        prefetchQueue.async {
            cb(targetUrl, finalUrl, text)
        }
    }

    fileprivate func scheduleOnRewrittenM3u8(rawText: String, finalUrl: String, params: ProxyParams) {
        prefetchQueue.async { [weak self] in
            self?.onRewrittenM3u8(rawText: rawText, finalUrl: finalUrl, params: params)
        }
    }

    private func handleMemoryWarning() {
        clearManifestCache()
        clearMasterCache()
        Self.locked(segCacheLock) {
            segCache.removeAll()
            rangeHeadCache.removeAll()
            nextSegMap.removeAll()
            nextSegOrder.removeAll()
        }
        Self.dnsCacheLock.lock()
        Self.dnsSafetyCache.removeAll(keepingCapacity: false)
        Self.dnsCacheLock.unlock()
    }

    private static func segKeyOf(url: String, ua: String, ref: String, origin: String, ck: String) -> String {
        return "\(url)\0\(ua)\0\(ref)\0\(origin)\0\(ck)"
    }

    private func getSegCache(key: String) -> SegCacheEntry? {
        let now = Date().timeIntervalSinceReferenceDate
        return Self.locked(segCacheLock) { segCache.get(key, now: now) }
    }

    private func getRangeHeadCache(key: String) -> RangeHeadEntry? {
        let now = Date().timeIntervalSinceReferenceDate
        return Self.locked(segCacheLock) { rangeHeadCache.get(key, now: now) }
    }

    @discardableResult
    private func putRangeHeadCache(key: String, contentType: String, body: Data, totalSize: Int64) -> RangeHeadEntry? {
        guard !key.isEmpty, !body.isEmpty, body.count <= Self.rangeHeadChunkBytes, totalSize > 0 else { return nil }
        let now = Date().timeIntervalSinceReferenceDate
        let entry = RangeHeadEntry(contentType: contentType, body: body, totalSize: totalSize, at: now)
        Self.locked(segCacheLock) { rangeHeadCache.put(key, value: entry) }
        return entry
    }

    private static func parseContentRangeTotal(_ header: String?) -> Int64 {
        guard let raw = header?.trimmingCharacters(in: .whitespacesAndNewlines),
              let slash = raw.lastIndex(of: "/") else { return 0 }
        let totalStr = raw[raw.index(after: slash)...].trimmingCharacters(in: .whitespaces)
        return Int64(totalStr) ?? 0
    }

    @discardableResult
    private func putSegCache(key: String, contentType: String, body: Data) -> SegCacheEntry? {
        guard !key.isEmpty, !body.isEmpty, body.count <= Self.segMaxSingleBytes else { return nil }
        let now = Date().timeIntervalSinceReferenceDate
        let entry = SegCacheEntry(contentType: contentType, body: body, at: now)
        Self.locked(segCacheLock) { segCache.put(key, value: entry) }
        return entry
    }

    private func clearSegCache() {
        let (segWaiters, prewarmWaiters, headWaiters) = Self.locked(segCacheLock) { () -> ([[(SegCacheEntry?) -> Void]], [[(ManifestCacheEntry?) -> Void]], [[(RangeHeadEntry?) -> Void]]) in
            segCache.removeAll()
            rangeHeadCache.removeAll()
            nextSegMap.removeAll()
            nextSegOrder.removeAll()
            let sw = Array(segInflight.values)
            let pw = Array(prewarmInflight.values)
            let hw = Array(rangeHeadInflight.values)
            segInflight.removeAll()
            prewarmInflight.removeAll()
            rangeHeadInflight.removeAll()
            return (sw, pw, hw)
        }
        for list in segWaiters { for cb in list { cb(nil) } }
        for list in prewarmWaiters { for cb in list { cb(nil) } }
        for list in headWaiters { for cb in list { cb(nil) } }
    }

    private func attachInflightSeg(key: String, waiter: @escaping (SegCacheEntry?) -> Void) -> Bool {
        segCacheLock.lock()
        defer { segCacheLock.unlock() }
        guard var list = segInflight[key] else { return false }
        list.append(waiter)
        segInflight[key] = list
        return true
    }

    private func finishSegInflight(key: String, entry: SegCacheEntry?) {
        let waiters = Self.locked(segCacheLock) { () -> [(SegCacheEntry?) -> Void] in
            return segInflight.removeValue(forKey: key) ?? []
        }
        for cb in waiters { cb(entry) }
    }

    private func attachInflightPrewarm(key: String, waiter: @escaping (ManifestCacheEntry?) -> Void) -> Bool {
        segCacheLock.lock()
        defer { segCacheLock.unlock() }
        guard var list = prewarmInflight[key] else { return false }
        list.append(waiter)
        prewarmInflight[key] = list
        return true
    }

    private func finishPrewarmInflight(key: String, entry: ManifestCacheEntry?) {
        let waiters = Self.locked(segCacheLock) { () -> [(ManifestCacheEntry?) -> Void] in
            return prewarmInflight.removeValue(forKey: key) ?? []
        }
        for cb in waiters { cb(entry) }
    }

    private func attachInflightRangeHead(key: String, waiter: @escaping (RangeHeadEntry?) -> Void) -> Bool {
        segCacheLock.lock()
        defer { segCacheLock.unlock() }
        guard var list = rangeHeadInflight[key] else { return false }
        list.append(waiter)
        rangeHeadInflight[key] = list
        return true
    }

    private func finishRangeHeadInflight(key: String, entry: RangeHeadEntry?) {
        let waiters = Self.locked(segCacheLock) { () -> [(RangeHeadEntry?) -> Void] in
            return rangeHeadInflight.removeValue(forKey: key) ?? []
        }
        for cb in waiters { cb(entry) }
    }

    private func prefetchSegment(_ spec: NextSegSpec) {
        guard let targetUrl = URL(string: spec.url),
              Self.isAllowedUpstreamUrl(targetUrl, listenPort: self.port) else { return }
        let key = Self.segKeyOf(url: spec.url, ua: spec.ua, ref: spec.ref, origin: spec.origin, ck: spec.ck)
        if getSegCache(key: key) != nil { return }
        segCacheLock.lock()
        if segInflight[key] != nil || segInflight.count >= 8 {
            segCacheLock.unlock()
            return
        }
        segInflight[key] = []
        segCacheLock.unlock()

        stateLock.lock()
        let pSession = prefetchSession
        stateLock.unlock()
        guard let session = pSession else {
            finishSegInflight(key: key, entry: nil)
            return
        }
        var req = URLRequest(url: targetUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        Self.applyHeaders(to: &req, ua: spec.ua, ref: spec.ref, origin: spec.origin, ck: spec.ck, range: "", acceptIdentity: true)
        let task = session.dataTask(with: req)
        prefetchDelegate.register(
            taskId: task.taskIdentifier,
            targetUrl: spec.url,
            ua: spec.ua,
            ref: spec.ref,
            origin: spec.origin,
            ck: spec.ck,
            acceptIdentity: true,
            maxBytes: Self.segMaxSingleBytes,
            acceptStatus: { $0 == 200 },
            completion: { [weak self] data, http, error in
                guard let self = self else { return }
                var stored: SegCacheEntry?
                if error == nil,
                   let http = http,
                   http.statusCode == 200,
                   let data = data,
                   !data.isEmpty,
                   data.count <= Self.segMaxSingleBytes {
                    let ct = http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream"
                    stored = self.putSegCache(key: key, contentType: ct, body: data)
                }
                self.finishSegInflight(key: key, entry: stored)
            }
        )
        task.resume()
    }

    private func triggerLookahead(segKey: String) {
        var specs: [NextSegSpec] = []
        segCacheLock.lock()
        var curKey = segKey
        for _ in 0..<3 {
            guard let next = nextSegMap[curKey] else { break }
            specs.append(next)
            curKey = Self.segKeyOf(url: next.url, ua: next.ua, ref: next.ref, origin: next.origin, ck: next.ck)
        }
        segCacheLock.unlock()
        for s in specs {
            prefetchSegment(s)
        }
    }

    private func registerVodPrefetch(rawText: String, finalUrl: String, ua: String, ref: String, origin: String, ck: String) {
        let hasByteRange = rawText.contains("#EXT-X-BYTERANGE") || rawText.contains("BYTERANGE=")
        let extracted = Self.extractVodSegments(rawText, baseUrl: finalUrl)
        let baseHost = Self.hostOf(finalUrl)
        let makeSpec: (String) -> NextSegSpec = { u in
            NextSegSpec(url: u, ua: ua, ref: ref, origin: origin, ck: Self.sameHostCookie(targetUrl: u, baseHost: baseHost, ck: ck))
        }

        // Always prefetch standalone #EXT-X-MAP init and AES-128 #EXT-X-KEY URIs even when #EXT-X-BYTERANGE is present.
        if let initUrl = extracted.initUrl {
            prefetchSegment(makeSpec(initUrl))
        }
        if rawText.range(of: "#EXT-X-KEY:", options: .caseInsensitive) != nil {
            let parsedBase = URL(string: finalUrl)
            var prefetchedKeys = 0
            for raw in Self.splitLines(rawText) {
                let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                let upper = line.uppercased()
                guard upper.hasPrefix("#EXT-X-KEY:"), !upper.contains("METHOD=NONE") else { continue }
                let ns = line as NSString
                if let m = Self.uriRegex?.firstMatch(in: line, options: [], range: NSRange(location: 0, length: ns.length)),
                   m.numberOfRanges >= 2 {
                    let keyUrl = Self.resolveRelative(ns.substring(with: m.range(at: 1)), parsedBase: parsedBase)
                    if keyUrl.hasPrefix("http://") || keyUrl.hasPrefix("https://") {
                        prefetchSegment(makeSpec(keyUrl))
                        prefetchedKeys += 1
                        if prefetchedKeys >= 2 { break }
                    }
                }
            }
        }
        guard !hasByteRange, !extracted.segUrls.isEmpty else { return }
        let limit = min(extracted.segUrls.count, Self.maxNextSegEntries)
        segCacheLock.lock()
        for i in 0..<(limit - 1) {
            let u0 = extracted.segUrls[i]
            let s0 = makeSpec(u0)
            let k0 = Self.segKeyOf(url: s0.url, ua: s0.ua, ref: s0.ref, origin: s0.origin, ck: s0.ck)
            if nextSegMap[k0] == nil {
                nextSegOrder.append(k0)
                if nextSegOrder.count > Self.maxNextSegEntries {
                    let old = nextSegOrder.removeFirst()
                    nextSegMap.removeValue(forKey: old)
                }
            }
            nextSegMap[k0] = makeSpec(extracted.segUrls[i + 1])
        }
        segCacheLock.unlock()

        for i in 0..<min(3, extracted.segUrls.count) {
            prefetchSegment(makeSpec(extracted.segUrls[i]))
        }
    }

    fileprivate func onRewrittenM3u8(rawText: String, finalUrl: String, params: ProxyParams, depth: Int = 0) {
        let isMaster = rawText.contains("#EXT-X-STREAM-INF")
        if isMaster {
            guard depth == 0 else { return }
            let baseHost = Self.hostOf(finalUrl)
            let bestVar = Self.pickBestHlsVariantUrl(rawText, baseUrl: finalUrl)
            let audioUrl = Self.pickDefaultHlsAudioUrl(rawText, baseUrl: finalUrl)
            if let v = bestVar, v != finalUrl {
                prewarmInternal(
                    targetRaw: v,
                    ua: params.ua,
                    ref: params.ref,
                    origin: params.origin,
                    ck: Self.sameHostCookie(targetUrl: v, baseHost: baseHost, ck: params.ck),
                    depth: depth + 1
                )
            }
            if let a = audioUrl, a != finalUrl, a != bestVar {
                prewarmInternal(
                    targetRaw: a,
                    ua: params.ua,
                    ref: params.ref,
                    origin: params.origin,
                    ck: Self.sameHostCookie(targetUrl: a, baseHost: baseHost, ck: params.ck),
                    depth: depth + 1
                )
            }
            return
        }
        if rawText.contains("#EXT-X-ENDLIST") || rawText.contains("#EXT-X-PLAYLIST-TYPE:VOD") {
            registerVodPrefetch(rawText: rawText, finalUrl: finalUrl, ua: params.ua, ref: params.ref, origin: params.origin, ck: params.ck)
        }
    }

    private static func isBinaryNonManifestUrl(_ url: URL) -> Bool {
        let p = url.path.lowercased()
        return p.hasSuffix(".mp4") || p.hasSuffix(".mkv") || p.hasSuffix(".webm")
            || p.hasSuffix(".ts") || p.hasSuffix(".m4s") || p.hasSuffix(".mp3")
            || p.hasSuffix(".aac") || p.hasSuffix(".avi") || p.hasSuffix(".mov")
    }

    private static func extractProxyHeaderFields(_ headers: [String: String]) -> (ua: String, ref: String, origin: String, ck: String) {
        var ua = defaultUserAgent
        var ref = ""
        var origin = ""
        var ck = ""
        for (k, v) in headers {
            let val = v.trimmingCharacters(in: .whitespacesAndNewlines)
            if val.isEmpty { continue }
            switch k.lowercased() {
            case "user-agent": ua = val
            case "referer", "referrer": ref = val
            case "origin": origin = val
            case "cookie": ck = val
            default: break
            }
        }
        if origin.isEmpty && !ref.isEmpty { origin = originOf(ref) }
        return (ua, ref, origin, ck)
    }

    /// Proactively pre-warm an HLS master/media manifest, its highest-quality video + default audio renditions, and first 3 VOD segments.
    func prewarm(url: String, headers: [String: String]) {
        var targetRaw = url.trimmingCharacters(in: .whitespacesAndNewlines)
        var (ua, ref, origin, ck) = Self.extractProxyHeaderFields(headers)
        // Unwrap already-proxied loopback URLs so avPrewarm/avPlay always warm the underlying manifest.
        let localBase = baseUrl
        if !localBase.isEmpty && targetRaw.hasPrefix(localBase + "/api/proxy?"),
           let comps = URLComponents(string: targetRaw) {
            let q = Self.parseQuery(comps.percentEncodedQuery)
            if let inner = q["url"]?.trimmingCharacters(in: .whitespacesAndNewlines), !inner.isEmpty {
                targetRaw = inner
                if let qUa = q["ua"], !qUa.isEmpty { ua = qUa }
                if let qRef = q["ref"], !qRef.isEmpty { ref = qRef }
                if let qOrigin = q["origin"], !qOrigin.isEmpty { origin = qOrigin }
                if let qCk = q["ck"], !qCk.isEmpty { ck = qCk }
                if origin.isEmpty && !ref.isEmpty { origin = Self.originOf(ref) }
            }
        }
        prewarmInternal(targetRaw: targetRaw, ua: ua, ref: ref, origin: origin, ck: ck, depth: 0)
    }

    private func prewarmInternal(targetRaw: String, ua: String, ref: String, origin: String, ck: String, depth: Int) {
        let proxyBase = baseUrl
        guard depth <= 1, !proxyBase.isEmpty,
              let targetUrl = URL(string: targetRaw),
              Self.isAllowedUpstreamUrl(targetUrl, listenPort: self.port) else { return }
        if Self.isBinaryNonManifestUrl(targetUrl) {
            guard depth == 0 else { return }
            let segKey = Self.segKeyOf(url: targetRaw, ua: ua, ref: ref, origin: origin, ck: ck)
            if getRangeHeadCache(key: segKey) != nil { return }
            segCacheLock.lock()
            if rangeHeadInflight[segKey] != nil || rangeHeadInflight.count >= 8 {
                segCacheLock.unlock()
                return
            }
            rangeHeadInflight[segKey] = []
            segCacheLock.unlock()

            prefetchQueue.async { [weak self] in
                guard let self = self else { return }
                self.stateLock.lock()
                let pSession = self.prefetchSession
                self.stateLock.unlock()
                guard let session = pSession else {
                    self.finishRangeHeadInflight(key: segKey, entry: nil)
                    return
                }
                var req = URLRequest(url: targetUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
                req.httpMethod = "GET"
                req.httpShouldHandleCookies = false
                Self.applyHeaders(to: &req, ua: ua, ref: ref, origin: origin, ck: ck, range: "bytes=0-\(Self.rangeHeadChunkBytes - 1)", acceptIdentity: true)
                let task = session.dataTask(with: req)
                self.prefetchDelegate.register(
                    taskId: task.taskIdentifier,
                    targetUrl: targetRaw,
                    ua: ua,
                    ref: ref,
                    origin: origin,
                    ck: ck,
                    acceptIdentity: true,
                    maxBytes: Self.rangeHeadChunkBytes,
                    acceptStatus: { $0 == 206 },
                    completion: { [weak self] data, http, error in
                        guard let self = self else { return }
                        var stored: RangeHeadEntry?
                        if error == nil,
                           let http = http,
                           http.statusCode == 206,
                           let data = data,
                           !data.isEmpty,
                           data.count <= Self.rangeHeadChunkBytes,
                           let cr = http.value(forHTTPHeaderField: "Content-Range"),
                           cr.lowercased().hasPrefix("bytes 0-") {
                            let total = Self.parseContentRangeTotal(cr)
                            if total > 0 {
                                let ct = http.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream"
                                stored = self.putRangeHeadCache(key: segKey, contentType: ct, body: data, totalSize: total)
                            }
                        }
                        self.finishRangeHeadInflight(key: segKey, entry: stored)
                    }
                )
                task.resume()
            }
            return
        }
        let manifestKey = "\(proxyBase)\0\(targetRaw)\0\(ua)\0\(ref)\0\(origin)\0\(ck)"
        if getManifestCache(key: manifestKey) != nil { return }
        segCacheLock.lock()
        if prewarmInflight[manifestKey] != nil || prewarmInflight.count >= 8 {
            segCacheLock.unlock()
            return
        }
        prewarmInflight[manifestKey] = []
        segCacheLock.unlock()

        prefetchQueue.async { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let pSession = self.prefetchSession
            self.stateLock.unlock()
            guard let session = pSession else {
                self.finishPrewarmInflight(key: manifestKey, entry: nil)
                return
            }
            var req = URLRequest(url: targetUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
            req.httpMethod = "GET"
            req.httpShouldHandleCookies = false
            Self.applyHeaders(to: &req, ua: ua, ref: ref, origin: origin, ck: ck, range: "", acceptIdentity: false)
            let task = session.dataTask(with: req)
            self.prefetchDelegate.register(
                taskId: task.taskIdentifier,
                targetUrl: targetRaw,
                ua: ua,
                ref: ref,
                origin: origin,
                ck: ck,
                acceptIdentity: false,
                maxBytes: Self.maxManifestBytes,
                acceptStatus: { $0 >= 200 && $0 < 400 },
                completion: { [weak self] data, http, error in
                    guard let self = self else { return }
                    guard error == nil,
                          let http = http,
                          http.statusCode >= 200 && http.statusCode < 400,
                          let data = data,
                          !data.isEmpty,
                          data.count <= Self.maxManifestBytes,
                          let rawText = String(data: data, encoding: .utf8),
                          rawText.contains("#EXTM3U") else {
                        self.finishPrewarmInflight(key: manifestKey, entry: nil)
                        return
                    }
                    let finalUrl = http.url?.absoluteString ?? targetRaw
                    let rewritten = Self.rewriteM3u8(
                        text: rawText,
                        baseUrl: finalUrl,
                        proxyBase: proxyBase,
                        ua: ua,
                        ref: ref,
                        origin: origin,
                        ck: ck
                    )
                    let body = Data(rewritten.utf8)
                    let ct = "application/vnd.apple.mpegurl; charset=utf-8"
                    let isMaster = rawText.contains("#EXT-X-STREAM-INF")
                    var storedEntry: ManifestCacheEntry?
                    if Self.isCacheableM3u8(rawText) {
                        storedEntry = self.putManifestCache(
                            key: manifestKey,
                            status: http.statusCode,
                            contentType: ct,
                            body: body,
                            finalUrl: finalUrl,
                            isMaster: isMaster
                        )
                    }
                    if isMaster {
                        self.recordMasterM3u8(targetUrl: targetRaw, finalUrl: finalUrl, text: rewritten)
                        self.notifyMasterM3u8Async(targetUrl: targetRaw, finalUrl: finalUrl, text: rewritten)
                    }
                    let waiterEntry = storedEntry ?? ManifestCacheEntry(
                        status: http.statusCode,
                        contentType: ct,
                        body: body,
                        at: Date().timeIntervalSinceReferenceDate,
                        finalUrl: finalUrl,
                        isMaster: isMaster
                    )
                    self.finishPrewarmInflight(key: manifestKey, entry: waiterEntry)
                    let pseudoParams = ProxyParams(
                        method: "GET",
                        targetUrl: targetRaw,
                        proxyBase: proxyBase,
                        ua: ua,
                        ref: ref,
                        origin: origin,
                        ck: ck,
                        clientRange: "",
                        isFetchRoute: false,
                        allowPublicCors: true,
                        trustedLocalOrigin: nil,
                        manifestCacheKey: manifestKey
                    )
                    self.onRewrittenM3u8(rawText: rawText, finalUrl: finalUrl, params: pseudoParams, depth: depth)
                }
            )
            task.resume()
        }
    }

    private func registerConnection(_ conn: NWConnection) -> Bool {
        let id = ObjectIdentifier(conn)
        stateLock.lock()
        defer { stateLock.unlock() }
        guard listener != nil, activeConnections.count < Self.maxActiveConnections else { return false }
        activeConnections[id] = conn
        return true
    }

    private func unregisterConnection(_ conn: NWConnection) {
        let id = ObjectIdentifier(conn)
        stateLock.lock()
        activeConnections.removeValue(forKey: id)
        stateLock.unlock()
    }

    static func unwrapProxiedTarget(_ rawUrl: String, proxyBase: String) -> String {
        let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let comps = URLComponents(string: trimmed) else {
            return trimmed
        }
        let pathLower = comps.path.lowercased()
        let isLocalLoopback = (comps.host?.lowercased() == "127.0.0.1" || comps.host?.lowercased() == "localhost")
        let matchesBase = !proxyBase.isEmpty && trimmed.hasPrefix(proxyBase + "/api/proxy?")
        if (matchesBase || (isLocalLoopback && pathLower == "/api/proxy")),
           let inner = parseQuery(comps.percentEncodedQuery)["url"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !inner.isEmpty {
            return inner
        }
        return trimmed
    }

    deinit {
        if let obs = memoryWarningObserver {
            NotificationCenter.default.removeObserver(obs)
            memoryWarningObserver = nil
        }
        stop()
    }

    func buildProxyUrl(target: String, headers: [String: String]) -> String {
        let base = baseUrl
        guard !base.isEmpty else { return target }
        let h = Self.extractProxyHeaderFields(headers)
        return Self.proxyLink(
            proxyBase: base,
            targetUrl: target,
            ua: h.ua,
            ref: h.ref,
            origin: h.origin,
            baseHost: Self.hostOf(target),
            ck: h.ck
        )
    }

    private func handleConnection(_ conn: NWConnection) {
        guard registerConnection(conn) else {
            conn.start(queue: connQueue)
            Self.sendJsonAndClose(conn: conn, status: 503, json: "{\"error\":\"proxy busy\"}", allowPublicCors: true, trustedOrigin: nil)
            return
        }
        let headerTimeout = DispatchWorkItem { [weak self, weak conn] in
            guard let conn = conn else { return }
            self?.unregisterConnection(conn)
            conn.cancel()
        }
        conn.stateUpdateHandler = { [weak self, weak conn] state in
            switch state {
            case .cancelled, .failed(_):
                headerTimeout.cancel()
                if let c = conn { self?.unregisterConnection(c) }
            default:
                break
            }
        }
        conn.start(queue: connQueue)
        connQueue.asyncAfter(deadline: .now() + Self.headerReadTimeoutSeconds, execute: headerTimeout)
        readRequest(conn: conn, buffer: Data(), timeoutItem: headerTimeout)
    }

    private func readRequest(conn: NWConnection, buffer: Data, timeoutItem: DispatchWorkItem) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, isComplete, error in
            guard let self = self else {
                timeoutItem.cancel()
                conn.cancel()
                return
            }
            if error != nil {
                timeoutItem.cancel()
                self.unregisterConnection(conn)
                conn.cancel()
                return
            }
            var acc = buffer
            if let chunk = data, !chunk.isEmpty {
                acc.append(chunk)
            }
            if let headerRange = acc.range(of: Self.headerEndMarker) {
                timeoutItem.cancel()
                let headerData = acc.subdata(in: 0..<headerRange.lowerBound)
                self.dispatchHttpRequest(conn: conn, headerData: headerData)
                return
            }
            if acc.count >= Self.maxRequestHeaderBytes {
                timeoutItem.cancel()
                Self.sendJsonAndClose(conn: conn, status: 431, json: "{\"error\":\"headers too large\"}", allowPublicCors: true, trustedOrigin: nil)
                return
            }
            if isComplete {
                timeoutItem.cancel()
                self.unregisterConnection(conn)
                conn.cancel()
                return
            }
            self.readRequest(conn: conn, buffer: acc, timeoutItem: timeoutItem)
        }
    }

    private func dispatchHttpRequest(conn: NWConnection, headerData: Data) {
        guard let rawText = String(data: headerData, encoding: .utf8) ?? String(data: headerData, encoding: .isoLatin1) else {
            Self.sendJsonAndClose(conn: conn, status: 400, json: "{\"error\":\"bad request\"}", allowPublicCors: false, trustedOrigin: nil)
            return
        }
        let lines = rawText.components(separatedBy: "\r\n")
        guard let reqLine = lines.first else {
            Self.sendJsonAndClose(conn: conn, status: 400, json: "{\"error\":\"empty request\"}", allowPublicCors: false, trustedOrigin: nil)
            return
        }
        let parts = reqLine.split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count >= 2 else {
            Self.sendJsonAndClose(conn: conn, status: 400, json: "{\"error\":\"malformed request line\"}", allowPublicCors: false, trustedOrigin: nil)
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

        guard let comps = URLComponents(string: "http://127.0.0.1" + rawTarget) else {
            Self.sendJsonAndClose(conn: conn, status: 400, json: "{\"error\":\"invalid path\"}", allowPublicCors: false, trustedOrigin: nil)
            return
        }
        let path = comps.path
        let isFetchRoute = (path == "/api/fetch")
        let allowPublicCors = !isFetchRoute
        let trustedOrigin = isFetchRoute ? Self.resolveTrustedLocalOrigin(reqHeaders["origin"]) : nil

        if method == "OPTIONS" {
            Self.sendOptionsAndClose(conn: conn, allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin)
            return
        }

        if path == "/api/health" {
            Self.sendJsonAndClose(conn: conn, status: 200, json: "{\"ok\":true,\"proxy\":true,\"platform\":\"ios\"}", allowPublicCors: true, trustedOrigin: nil)
            return
        }
        if path != "/api/proxy" && !isFetchRoute {
            Self.sendJsonAndClose(conn: conn, status: 404, json: "{\"error\":\"not found\"}", allowPublicCors: true, trustedOrigin: nil)
            return
        }
        if method != "GET" && method != "HEAD" {
            Self.sendJsonAndClose(conn: conn, status: 405, json: "{\"error\":\"method not allowed\"}", allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin)
            return
        }

        let query = Self.parseQuery(comps.percentEncodedQuery)
        let targetRaw = (query["url"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let targetUrl = URL(string: targetRaw) else {
            Self.sendJsonAndClose(conn: conn, status: 400, json: "{\"error\":\"invalid upstream url\"}", allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin)
            return
        }
        let targetScheme = targetUrl.scheme?.lowercased() ?? ""
        let canUseRamCache = (targetScheme == "http" || targetScheme == "https") && targetUrl.host != nil

        let ua = (query["ua"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let ref = (query["ref"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawOrigin = (query["origin"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let origin = rawOrigin.isEmpty ? Self.originOf(ref) : rawOrigin
        let ck = (query["ck"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let clientRange = reqHeaders["range"] ?? ""
        let proxyBase = baseUrl
        guard !proxyBase.isEmpty else {
            Self.sendJsonAndClose(conn: conn, status: 503, json: "{\"error\":\"proxy starting\"}", allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin)
            return
        }

        let effectiveUa = ua.isEmpty ? Self.defaultUserAgent : ua
        let manifestKey = "\(proxyBase)\0\(targetRaw)\0\(effectiveUa)\0\(ref)\0\(origin)\0\(ck)"
        let segKey = Self.segKeyOf(url: targetRaw, ua: effectiveUa, ref: ref, origin: origin, ck: ck)
        // Check RAM caches (and coalesce with in-flight prewarm/prefetch) before synchronous DNS SSRF validation.
        if canUseRamCache && !isFetchRoute && method == "GET" && clientRange.isEmpty {
            if let cached = getManifestCache(key: manifestKey) {
                sendCachedManifest(conn: conn, method: method, targetRaw: targetRaw, cached: cached)
                return
            }
            let attached = attachInflightPrewarm(key: manifestKey) { [weak self] entry in
                guard let self = self else { conn.cancel(); return }
                switch conn.state {
                case .cancelled, .failed(_): return
                default: break
                }
                if let cached = entry {
                    self.sendCachedManifest(conn: conn, method: method, targetRaw: targetRaw, cached: cached)
                } else {
                    self.connQueue.async { [weak self] in
                        switch conn.state {
                        case .cancelled, .failed(_): return
                        default: break
                        }
                        self?.continueDispatchUpstream(
                            conn: conn, method: method, targetUrl: targetUrl, targetRaw: targetRaw,
                            proxyBase: proxyBase, effectiveUa: effectiveUa, ref: ref, origin: origin,
                            ck: ck, clientRange: clientRange, isFetchRoute: isFetchRoute,
                            allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin,
                            manifestKey: manifestKey, segKey: segKey
                        )
                    }
                }
            }
            if attached { return }
            if let cached = getManifestCache(key: manifestKey) {
                sendCachedManifest(conn: conn, method: method, targetRaw: targetRaw, cached: cached)
                return
            }
        }
        if canUseRamCache && !isFetchRoute && (method == "GET" || method == "HEAD") {
            if let segHit = getSegCache(key: segKey),
               sendCachedSegment(conn: conn, method: method, segHit: segHit, clientRange: clientRange, segKey: segKey) {
                return
            }
            let attachedSeg = attachInflightSeg(key: segKey) { [weak self] entry in
                guard let self = self else { conn.cancel(); return }
                switch conn.state {
                case .cancelled, .failed(_): return
                default: break
                }
                if let segHit = entry,
                   self.sendCachedSegment(conn: conn, method: method, segHit: segHit, clientRange: clientRange, segKey: segKey) {
                    return
                }
                self.connQueue.async { [weak self] in
                    switch conn.state {
                    case .cancelled, .failed(_): return
                    default: break
                    }
                    self?.continueDispatchUpstream(
                        conn: conn, method: method, targetUrl: targetUrl, targetRaw: targetRaw,
                        proxyBase: proxyBase, effectiveUa: effectiveUa, ref: ref, origin: origin,
                        ck: ck, clientRange: clientRange, isFetchRoute: isFetchRoute,
                        allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin,
                        manifestKey: manifestKey, segKey: segKey
                    )
                }
            }
            if attachedSeg { return }
            if let segHit = getSegCache(key: segKey),
               sendCachedSegment(conn: conn, method: method, segHit: segHit, clientRange: clientRange, segKey: segKey) {
                return
            }
        }
        if canUseRamCache && !isFetchRoute && (method == "GET" || method == "HEAD") && !clientRange.isEmpty {
            if let headHit = getRangeHeadCache(key: segKey),
               sendCachedRangeHead(conn: conn, method: method, headHit: headHit, clientRange: clientRange) {
                return
            }
            let attachedHead = attachInflightRangeHead(key: segKey) { [weak self] entry in
                guard let self = self else { conn.cancel(); return }
                switch conn.state {
                case .cancelled, .failed(_): return
                default: break
                }
                if let headHit = entry,
                   self.sendCachedRangeHead(conn: conn, method: method, headHit: headHit, clientRange: clientRange) {
                    return
                }
                self.connQueue.async { [weak self] in
                    switch conn.state {
                    case .cancelled, .failed(_): return
                    default: break
                    }
                    self?.continueDispatchUpstream(
                        conn: conn, method: method, targetUrl: targetUrl, targetRaw: targetRaw,
                        proxyBase: proxyBase, effectiveUa: effectiveUa, ref: ref, origin: origin,
                        ck: ck, clientRange: clientRange, isFetchRoute: isFetchRoute,
                        allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin,
                        manifestKey: manifestKey, segKey: segKey
                    )
                }
            }
            if attachedHead { return }
            if let headHit = getRangeHeadCache(key: segKey),
               sendCachedRangeHead(conn: conn, method: method, headHit: headHit, clientRange: clientRange) {
                return
            }
        }
        continueDispatchUpstream(
            conn: conn, method: method, targetUrl: targetUrl, targetRaw: targetRaw,
            proxyBase: proxyBase, effectiveUa: effectiveUa, ref: ref, origin: origin,
            ck: ck, clientRange: clientRange, isFetchRoute: isFetchRoute,
            allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin,
            manifestKey: manifestKey, segKey: segKey
        )
    }

    private func sendCachedManifest(conn: NWConnection, method: String, targetRaw: String, cached: ManifestCacheEntry) {
        if cached.isMaster, let txt = String(data: cached.body, encoding: .utf8) {
            recordMasterM3u8(targetUrl: targetRaw, finalUrl: cached.finalUrl, text: txt)
            notifyMasterM3u8Async(targetUrl: targetRaw, finalUrl: cached.finalUrl, text: txt)
        }
        Self.sendPayloadAndClose(
            conn: conn,
            method: method,
            status: cached.status,
            contentType: cached.contentType,
            cacheControl: "no-store",
            body: cached.body,
            allowPublicCors: true,
            trustedOrigin: nil
        )
    }

    private func sendCachedSegment(conn: NWConnection, method: String, segHit: SegCacheEntry, clientRange: String, segKey: String) -> Bool {
        if clientRange.isEmpty {
            Self.sendPayloadAndClose(
                conn: conn,
                method: method,
                status: 200,
                contentType: segHit.contentType,
                cacheControl: "private, max-age=300",
                body: segHit.body,
                allowPublicCors: true,
                trustedOrigin: nil,
                acceptRanges: "bytes"
            )
            if method == "GET" {
                prefetchQueue.async { [weak self] in
                    self?.triggerLookahead(segKey: segKey)
                }
            }
            return true
        }
        switch Self.parseSingleByteRange(clientRange, totalLength: segHit.body.count) {
        case .single(let start, let end):
            let slice = segHit.body.subdata(in: start..<(end + 1))
            let hdr = Self.buildStreamResponseHeaders(
                status: 206,
                contentType: segHit.contentType,
                contentRange: "bytes \(start)-\(end)/\(segHit.body.count)",
                acceptRanges: "bytes",
                contentLength: Int64(slice.count),
                allowPublicCors: true,
                trustedOrigin: nil
            )
            var packet = hdr
            if method != "HEAD" && !slice.isEmpty {
                packet.append(slice)
            }
            conn.send(content: packet, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                conn.cancel()
            })
            if method == "GET" {
                prefetchQueue.async { [weak self] in
                    self?.triggerLookahead(segKey: segKey)
                }
            }
            return true
        case .unsatisfiable:
            let hdr = Self.buildStreamResponseHeaders(
                status: 416,
                contentType: "text/plain; charset=utf-8",
                contentRange: "bytes */\(segHit.body.count)",
                acceptRanges: "bytes",
                contentLength: 0,
                allowPublicCors: true,
                trustedOrigin: nil
            )
            conn.send(content: hdr, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                conn.cancel()
            })
            return true
        case .unsupported:
            return false
        }
    }

    private func sendCachedRangeHead(conn: NWConnection, method: String, headHit: RangeHeadEntry, clientRange: String) -> Bool {
        let cappedTotal = Int(min(headHit.totalSize, Int64(Int.max)))
        switch Self.parseSingleByteRange(clientRange, totalLength: cappedTotal) {
        case .single(let start, let rawEnd):
            if start >= 0 && start < headHit.body.count {
                let end = (start == 0 && rawEnd >= headHit.body.count) ? (headHit.body.count - 1) : rawEnd
                if end >= start && end < headHit.body.count {
                    let slice = headHit.body.subdata(in: start..<(end + 1))
                    let hdr = Self.buildStreamResponseHeaders(
                        status: 206,
                        contentType: headHit.contentType,
                        contentRange: "bytes \(start)-\(end)/\(headHit.totalSize)",
                        acceptRanges: "bytes",
                        contentLength: Int64(slice.count),
                        allowPublicCors: true,
                        trustedOrigin: nil
                    )
                    var packet = hdr
                    if method != "HEAD" && !slice.isEmpty {
                        packet.append(slice)
                    }
                    conn.send(content: packet, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                        conn.cancel()
                    })
                    return true
                }
            }
            return false
        default:
            return false
        }
    }

    private func continueDispatchUpstream(
        conn: NWConnection,
        method: String,
        targetUrl: URL,
        targetRaw: String,
        proxyBase: String,
        effectiveUa: String,
        ref: String,
        origin: String,
        ck: String,
        clientRange: String,
        isFetchRoute: Bool,
        allowPublicCors: Bool,
        trustedOrigin: String?,
        manifestKey: String,
        segKey: String
    ) {
        guard Self.isAllowedUpstreamUrl(targetUrl, listenPort: self.port) else {
            Self.sendJsonAndClose(conn: conn, status: 403, json: "{\"error\":\"blocked upstream url\"}", allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin)
            return
        }
        if !isFetchRoute && method == "GET" {
            prefetchQueue.async { [weak self] in
                self?.triggerLookahead(segKey: segKey)
            }
        }

        stateLock.lock()
        let session = urlSession
        stateLock.unlock()
        guard let activeSession = session else {
            Self.sendJsonAndClose(conn: conn, status: 503, json: "{\"error\":\"proxy stopped\"}", allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin)
            return
        }

        let params = ProxyParams(
            method: method,
            targetUrl: targetRaw,
            proxyBase: proxyBase,
            ua: effectiveUa,
            ref: ref,
            origin: origin,
            ck: ck,
            clientRange: clientRange,
            isFetchRoute: isFetchRoute,
            allowPublicCors: allowPublicCors,
            trustedLocalOrigin: trustedOrigin,
            manifestCacheKey: manifestKey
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
            range: params.clientRange,
            acceptIdentity: !params.clientRange.isEmpty
                || (!params.isFetchRoute && !Self.looksLikeM3u8(lowerUrl: params.targetUrl.lowercased(), lowerContentType: ""))
        )

        let task = activeSession.dataTask(with: upstreamReq)
        let ctx = StreamContext(conn: conn, params: params)
        ctx.task = task
        sessionDelegate.register(ctx, for: task.taskIdentifier)

        conn.stateUpdateHandler = { [weak self, weak conn, weak ctx, weak task] state in
            switch state {
            case .cancelled, .failed(_):
                if let c = conn { self?.unregisterConnection(c) }
                if let ctx = ctx {
                    ctx.lock.lock()
                    let wasSuspended = ctx.taskSuspended
                    ctx.taskSuspended = false
                    ctx.closed = true
                    ctx.lock.unlock()
                    if wasSuspended { task?.resume() }
                }
                task?.cancel()
            default:
                break
            }
        }
        task.resume()
    }

    fileprivate static func parseQuery(_ rawQuery: String?) -> [String: String] {
        var query: [String: String] = [:]
        guard let raw = rawQuery, !raw.isEmpty else { return query }
        for pair in raw.split(separator: "&", omittingEmptySubsequences: true) {
            if let eq = pair.firstIndex(of: "=") {
                let rawKey = String(pair[..<eq]).replacingOccurrences(of: "+", with: " ")
                let rawVal = String(pair[pair.index(after: eq)...]).replacingOccurrences(of: "+", with: " ")
                let key = rawKey.removingPercentEncoding ?? rawKey
                let val = rawVal.removingPercentEncoding ?? rawVal
                if !key.isEmpty {
                    query[key] = val
                }
            } else {
                let rawKey = String(pair).replacingOccurrences(of: "+", with: " ")
                let key = rawKey.removingPercentEncoding ?? rawKey
                if !key.isEmpty {
                    query[key] = ""
                }
            }
        }
        return query
    }

    fileprivate static func applyHeaders(
        to req: inout URLRequest,
        ua: String,
        ref: String,
        origin: String,
        ck: String,
        range: String,
        acceptIdentity: Bool = false
    ) {
        req.setValue(sanitizeHeader(ua.isEmpty ? defaultUserAgent : ua), forHTTPHeaderField: "User-Agent")
        req.setValue("*/*", forHTTPHeaderField: "Accept")
        if !range.isEmpty || acceptIdentity {
            req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        }
        if !ref.isEmpty { req.setValue(sanitizeHeader(ref), forHTTPHeaderField: "Referer") }
        if !origin.isEmpty { req.setValue(sanitizeHeader(origin), forHTTPHeaderField: "Origin") }
        if !ck.isEmpty { req.setValue(sanitizeHeader(ck), forHTTPHeaderField: "Cookie") }
        if !range.isEmpty { req.setValue(sanitizeHeader(range), forHTTPHeaderField: "Range") }
    }

    private static func isDisallowedIpv4Bytes(_ b0: UInt8, _ b1: UInt8, _ b2: UInt8, _ b3: UInt8) -> Bool {
        // Block 0.0.0.0/8, 127.0.0.0/8 (loopback), 169.254.0.0/16 (link-local / IMDS), 224.0.0.0/4+ (multicast / reserved)
        return b0 == 0 || b0 == 127 || (b0 == 169 && b1 == 254) || b0 >= 224
    }

    private static func isDisallowedIpv6Bytes(_ bytes: [UInt8]) -> Bool {
        guard bytes.count == 16 else { return true }
        let b0 = bytes[0]
        let b1 = bytes[1]
        // Multicast ff00::/8
        if b0 == 0xFF { return true }
        // Link-local fe80::/10 (fe80:: through febf::)
        if b0 == 0xFE && (b1 & 0xC0) == 0x80 { return true }
        // Unique Local fc00::/7 (includes AWS IMDSv2 fd00:ec2::254)
        if (b0 & 0xFE) == 0xFC { return true }
        // IPv4-mapped IPv6 ::ffff:0:0/96 (both dotted and hex forms)
        var zeroFirst10 = true
        for i in 0..<10 {
            if bytes[i] != 0 { zeroFirst10 = false; break }
        }
        if zeroFirst10 && bytes[10] == 0xFF && bytes[11] == 0xFF {
            return isDisallowedIpv4Bytes(bytes[12], bytes[13], bytes[14], bytes[15])
        }
        // Unspecified ::, loopback ::1, and deprecated IPv4-compatible ::/96
        if zeroFirst10 && bytes[10] == 0 && bytes[11] == 0 {
            if bytes[12] == 0 && bytes[13] == 0 && bytes[14] == 0 && (bytes[15] == 0 || bytes[15] == 1) {
                return true
            }
            return isDisallowedIpv4Bytes(bytes[12], bytes[13], bytes[14], bytes[15])
        }
        // NAT64 Well-Known Prefix 64:ff9b::/96 and Local-Use 64:ff9b:1::/48
        if b0 == 0x00 && b1 == 0x64 && bytes[2] == 0xFF && bytes[3] == 0x9B {
            var nat64ZeroMid = true
            for i in 4..<12 {
                if bytes[i] != 0 { nat64ZeroMid = false; break }
            }
            if nat64ZeroMid || (bytes[4] == 0 && bytes[5] == 1) {
                return true
            }
        }
        // 6to4 2002::/16 wrapping disallowed IPv4
        if b0 == 0x20 && b1 == 0x02 && isDisallowedIpv4Bytes(bytes[2], bytes[3], bytes[4], bytes[5]) {
            return true
        }
        return false
    }

    private enum LiteralIpSafety {
        case notIp
        case allowed
        case blocked
    }

    private static func classifyLiteralIp(_ rawHost: String) -> LiteralIpSafety {
        var host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if host.hasPrefix("[") && host.hasSuffix("]") && host.count >= 2 {
            host = String(host.dropFirst().dropLast())
        }
        if let pctIdx = host.firstIndex(of: "%") {
            host = String(host[..<pctIdx])
        }
        while host.hasSuffix(".") {
            host = String(host.dropLast())
        }
        guard !host.isEmpty else { return .blocked }
        var addr4 = in_addr()
        if inet_pton(AF_INET, host, &addr4) == 1 {
            let b = withUnsafeBytes(of: &addr4) { Array($0) }
            return (b.count == 4 && !isDisallowedIpv4Bytes(b[0], b[1], b[2], b[3])) ? .allowed : .blocked
        }
        var addr6 = in6_addr()
        if inet_pton(AF_INET6, host, &addr6) == 1 {
            let b = withUnsafeBytes(of: &addr6) { Array($0) }
            return !isDisallowedIpv6Bytes(b) ? .allowed : .blocked
        }
        var atonAddr = in_addr()
        if inet_aton(host, &atonAddr) == 1 {
            let b = withUnsafeBytes(of: &atonAddr) { Array($0) }
            return (b.count == 4 && !isDisallowedIpv4Bytes(b[0], b[1], b[2], b[3])) ? .allowed : .blocked
        }
        return .notIp
    }

    static func isDisallowedIpLiteral(_ rawHost: String) -> Bool {
        return classifyLiteralIp(rawHost) == .blocked
    }

    private static func containsControlScalar(_ s: String) -> Bool {
        return s.unicodeScalars.contains { $0 == "\r" || $0 == "\n" || $0 == "\0" }
    }

    fileprivate static func isAllowedUpstreamUrl(_ url: URL, listenPort: UInt16 = activeListenPort) -> Bool {
        let rawStr = url.absoluteString
        if containsControlScalar(rawStr) { return false }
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

        let targetPort = url.port ?? (scheme == "https" ? 443 : 80)
        if listenPort > 0 && targetPort == Int(listenPort)
            && (host == "localhost" || host.hasSuffix(".localhost") || host == "127.0.0.1" || host == "::1") {
            return false
        }

        if host == "localhost" || host.hasSuffix(".localhost")
            || host == "::1" || host == "::" || host == "0:0:0:0:0:0:0:1"
            || host == "0.0.0.0" || host == "0"
            || host == "metadata.google.internal" || host.hasSuffix(".metadata.google.internal")
            || host == "metadata.goog" || host.hasSuffix(".metadata.goog")
            || host == "metadata" || host == "instance-data"
            || host == "fd00:ec2::254" {
            return false
        }

        // Fast literal IP check via inet_pton / inet_aton (catches IPv4, IPv6, hex/dotted IPv4-mapped IPv6)
        switch classifyLiteralIp(host) {
        case .allowed: return true
        case .blocked: return false
        case .notIp: break
        }

        // Fast 60s TTL cache for DNS SSRF validation so HLS/DASH segments skip repeated blocking getaddrinfo() calls
        let now = Date().timeIntervalSinceReferenceDate
        Self.dnsCacheLock.lock()
        if let cached = Self.dnsSafetyCache[host], cached.expiresAt > now {
            Self.dnsCacheLock.unlock()
            return cached.safe
        }
        Self.dnsCacheLock.unlock()

        // Resolve hostname via getaddrinfo and validate every returned address
        var hints = addrinfo()
        hints.ai_family = AF_UNSPEC
        hints.ai_socktype = SOCK_STREAM
        var resPtr: UnsafeMutablePointer<addrinfo>?
        let rc = getaddrinfo(host, nil, &hints, &resPtr)
        guard rc == 0, let first = resPtr else {
            return false
        }
        defer { freeaddrinfo(first) }

        var cur: UnsafeMutablePointer<addrinfo>? = first
        var sawAddress = false
        var allSafe = true
        while let node = cur {
            if let sa = node.pointee.ai_addr {
                let family = Int32(sa.pointee.sa_family)
                if family == AF_INET {
                    sawAddress = true
                    var addrIn4 = sockaddr_in()
                    memcpy(&addrIn4, sa, MemoryLayout<sockaddr_in>.size)
                    var a4 = addrIn4.sin_addr
                    let b = withUnsafeBytes(of: &a4) { Array($0) }
                    if b.count != 4 || isDisallowedIpv4Bytes(b[0], b[1], b[2], b[3]) {
                        allSafe = false
                        break
                    }
                } else if family == AF_INET6 {
                    sawAddress = true
                    var addrIn6 = sockaddr_in6()
                    memcpy(&addrIn6, sa, MemoryLayout<sockaddr_in6>.size)
                    var a6 = addrIn6.sin6_addr
                    let b = withUnsafeBytes(of: &a6) { Array($0) }
                    if b.count != 16 || isDisallowedIpv6Bytes(b) {
                        allSafe = false
                        break
                    }
                }
            }
            cur = node.pointee.ai_next
        }
        let result = sawAddress && allSafe
        Self.dnsCacheLock.lock()
        if Self.dnsSafetyCache.count >= 256 {
            for (k, v) in Self.dnsSafetyCache where v.expiresAt <= now {
                Self.dnsSafetyCache.removeValue(forKey: k)
            }
            if Self.dnsSafetyCache.count >= 256 {
                let dropCount = max(1, Self.dnsSafetyCache.count / 2)
                let oldestKeys = Self.dnsSafetyCache
                    .sorted { $0.value.expiresAt < $1.value.expiresAt }
                    .prefix(dropCount)
                    .map { $0.key }
                for k in oldestKeys {
                    Self.dnsSafetyCache.removeValue(forKey: k)
                }
            }
        }
        Self.dnsSafetyCache[host] = (safe: result, expiresAt: now + 60.0)
        Self.dnsCacheLock.unlock()
        return result
    }

    private static let dnsCacheLock = NSLock()
    private static var dnsSafetyCache: [String: (safe: Bool, expiresAt: TimeInterval)] = [:]

    fileprivate static func isCacheableM3u8(_ text: String) -> Bool {
        return text.contains("#EXT-X-ENDLIST")
            || text.contains("#EXT-X-PLAYLIST-TYPE:VOD")
            || text.contains("#EXT-X-STREAM-INF")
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

    private static func shouldSkipM3u8Rewrite(_ rawUri: String, alreadyProxiedPrefix: String) -> Bool {
        let trimmed = rawUri.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return true }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("skd:") || lower.hasPrefix("data:") || lower.hasPrefix("urn:") {
            return true
        }
        if trimmed.hasPrefix(alreadyProxiedPrefix) || trimmed.hasPrefix("/api/proxy") {
            return true
        }
        if let u = URL(string: trimmed),
           let host = u.host?.lowercased(),
           (host == "127.0.0.1" || host == "localhost"),
           (u.path.lowercased() == "/api/proxy" || u.path.lowercased().hasPrefix("/api/proxy/")) {
            return true
        }
        return false
    }

    /// Split playlist text into lines without copying the whole manifest; treats CRLF and LF alike.
    static func splitLines(_ text: String) -> [Substring] {
        var lines: [Substring] = []
        var start = text.startIndex
        var i = start
        while i < text.endIndex {
            let c = text[i]
            if c == "\r" {
                let next = text.index(after: i)
                if next < text.endIndex && text[next] == "\n" {
                    lines.append(text[start..<i])
                    i = text.index(after: next)
                    start = i
                    continue
                }
            } else if c == "\n" {
                lines.append(text[start..<i])
                i = text.index(after: i)
                start = i
                continue
            }
            i = text.index(after: i)
        }
        lines.append(text[start..<text.endIndex])
        return lines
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
        let parsedBaseUrl = URL(string: baseUrl)
        let alreadyProxiedPrefix = proxyBase + "/api/proxy"
        let proxyPrefix = alreadyProxiedPrefix + "?url="
        var tailNoCk = ""
        if !ua.isEmpty { tailNoCk += "&ua=\(encodeQueryValue(ua))" }
        if !ref.isEmpty { tailNoCk += "&ref=\(encodeQueryValue(ref))" }
        if !origin.isEmpty { tailNoCk += "&origin=\(encodeQueryValue(origin))" }
        let tailWithCk = ck.isEmpty ? tailNoCk : (tailNoCk + "&ck=\(encodeQueryValue(ck))")

        let lines = Self.splitLines(text)
        var joined = ""
        joined.reserveCapacity(text.utf8.count + 256)
        let regex = uriRegex

        for rawLine in lines {
            let line = String(rawLine)
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                joined += "\n"
                continue
            }
            if trimmed.hasPrefix("#") {
                if let regex = regex, line.contains("URI=\"") {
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
                            if shouldSkipM3u8Rewrite(rawUri, alreadyProxiedPrefix: alreadyProxiedPrefix) {
                                rewritten += "URI=\"\(rawUri)\""
                            } else {
                                let resolved = resolveRelative(rawUri, parsedBase: parsedBaseUrl)
                                if shouldSkipM3u8Rewrite(resolved, alreadyProxiedPrefix: alreadyProxiedPrefix) {
                                    rewritten += "URI=\"\(rawUri)\""
                                } else {
                                    let proxied = proxyLinkPrecomputed(
                                        proxyPrefix: proxyPrefix,
                                        targetUrl: resolved,
                                        baseHost: baseHost,
                                        ck: ck,
                                        tailNoCk: tailNoCk,
                                        tailWithCk: tailWithCk
                                    )
                                    rewritten += "URI=\"\(proxied)\""
                                }
                            }
                            cursor = fullRange.location + fullRange.length
                        }
                        if cursor < nsLine.length {
                            rewritten += nsLine.substring(from: cursor)
                        }
                        joined += rewritten + "\n"
                        continue
                    }
                }
                joined += line + "\n"
                continue
            }
            if shouldSkipM3u8Rewrite(trimmed, alreadyProxiedPrefix: alreadyProxiedPrefix) {
                joined += line + "\n"
                continue
            }
            let resolved = resolveRelative(trimmed, parsedBase: parsedBaseUrl)
            if shouldSkipM3u8Rewrite(resolved, alreadyProxiedPrefix: alreadyProxiedPrefix) {
                joined += line + "\n"
                continue
            }
            joined += proxyLinkPrecomputed(
                proxyPrefix: proxyPrefix,
                targetUrl: resolved,
                baseHost: baseHost,
                ck: ck,
                tailNoCk: tailNoCk,
                tailWithCk: tailWithCk
            ) + "\n"
        }
        return joined.contains("#EXT-X-STREAM-INF") ? sortHlsMasterHighestFirst(joined) : joined
    }

    private static func normalizeResolutionHeight(width w: Int, height h: Int) -> Int {
        let widthTier = w >= 3800 ? 2160 : (w >= 2500 ? 1440 : (w >= 1900 ? 1080 : (w >= 1260 ? 720 : 0)))
        return max(h, widthTier)
    }

    private static func heightFromBandwidth(_ bw: Int64, modernCodec: Bool) -> Int {
        if bw >= (modernCodec ? 5_500_000 : 9_000_000) { return 2160 }
        if bw >= (modernCodec ? 3_800_000 : 6_000_000) { return 1440 }
        if bw >= 2_500_000 { return 1080 }
        if bw >= 1_000_000 { return 720 }
        return bw > 0 ? 480 : 0
    }

    private static func parseHlsBandwidth(_ line: String) -> Int64 {
        let ns = line as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        if let bm = bwRegex?.firstMatch(in: line, options: [], range: fullRange), bm.numberOfRanges >= 2,
           let val = Int64(ns.substring(with: bm.range(at: 1))) {
            return val
        }
        if let abm = avgBwRegex?.firstMatch(in: line, options: [], range: fullRange), abm.numberOfRanges >= 2,
           let val = Int64(ns.substring(with: abm.range(at: 1))) {
            return val
        }
        return 0
    }

    private static func parseHlsHeight(_ line: String, bw: Int64) -> Int {
        let ns = line as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        if let rm = resRegex?.firstMatch(in: line, options: [], range: fullRange), rm.numberOfRanges >= 3 {
            let w = Int(ns.substring(with: rm.range(at: 1))) ?? 0
            let rh = Int(ns.substring(with: rm.range(at: 2))) ?? 0
            return normalizeResolutionHeight(width: w, height: rh)
        }
        if bw > 0 {
            var modernCodec = false
            if let cm = codecsRegex?.firstMatch(in: line, options: [], range: fullRange), cm.numberOfRanges >= 2 {
                let codecStr = ns.substring(with: cm.range(at: 1))
                let cns = codecStr as NSString
                modernCodec = modernCodecRegex?.firstMatch(in: codecStr, options: [], range: NSRange(location: 0, length: cns.length)) != nil
            }
            return heightFromBandwidth(bw, modernCodec: modernCodec)
        }
        return 0
    }

    /// Reorder #EXT-X-STREAM-INF variants highest resolution/bandwidth first so iOS AVPlayer starts at 4K/1080p on Frame 1.
    static func sortHlsMasterHighestFirst(_ text: String) -> String {
        guard text.range(of: "#EXT-X-STREAM-INF", options: .caseInsensitive) != nil else { return text }
        let lines = Self.splitLines(text).map(String.init)
        struct VariantBlock {
            let blockLines: [String]
            let height: Int
            let bw: Int64
            let idx: Int
        }
        enum Slot {
            case line(String)
            case variant
        }
        var slots: [Slot] = []
        slots.reserveCapacity(lines.count)
        var variants: [VariantBlock] = []
        var i = 0
        while i < lines.count {
            var trimmed = lines[i].trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("\u{FEFF}") { trimmed = String(trimmed.dropFirst()) }
            if trimmed.range(of: "#EXT-X-STREAM-INF:", options: [.caseInsensitive, .anchored]) != nil {
                var block: [String] = [lines[i]]
                var j = i + 1
                while j < lines.count {
                    let nt = lines[j].trimmingCharacters(in: .whitespacesAndNewlines)
                    block.append(lines[j])
                    if !nt.isEmpty && !nt.hasPrefix("#") { break }
                    j += 1
                }
                if j < lines.count {
                    let bw = parseHlsBandwidth(trimmed)
                    let h = parseHlsHeight(trimmed, bw: bw)
                    variants.append(VariantBlock(blockLines: block, height: h, bw: bw, idx: variants.count))
                    slots.append(.variant)
                    i = j + 1
                    continue
                }
            }
            slots.append(.line(lines[i]))
            i += 1
        }
        guard variants.count >= 2 else { return text }
        var alreadySorted = true
        for k in 1..<variants.count {
            let prev = variants[k - 1]
            let cur = variants[k]
            if cur.height > prev.height || (cur.height == prev.height && cur.bw > prev.bw) {
                alreadySorted = false
                break
            }
        }
        if alreadySorted { return text }
        let sorted = variants.sorted { a, b in
            if a.height != b.height { return a.height > b.height }
            if a.bw != b.bw { return a.bw > b.bw }
            return a.idx < b.idx
        }
        var result: [String] = []
        result.reserveCapacity(lines.count)
        var vCur = 0
        for s in slots {
            switch s {
            case .line(let l): result.append(l)
            case .variant:
                result.append(contentsOf: sorted[vCur].blockLines)
                vCur += 1
            }
        }
        return result.joined(separator: "\n")
    }

    private static func pickBestHlsVariant(_ masterText: String, baseUrl: String) -> (url: String?, audioGroup: String?) {
        let parsedBase = URL(string: baseUrl)
        var bestUrl: String?
        var bestAudioGroup: String?
        var bestH = -1
        var bestBw: Int64 = -1
        var pendingH = 0
        var pendingBw: Int64 = 0
        var pendingAudioGroup: String?
        var expectUri = false
        for raw in Self.splitLines(masterText) {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            if line.range(of: "#EXT-X-STREAM-INF:", options: [.caseInsensitive, .anchored]) != nil {
                pendingBw = parseHlsBandwidth(line)
                pendingH = parseHlsHeight(line, bw: pendingBw)
                let ns = line as NSString
                if let am = audioGroupRegex?.firstMatch(in: line, options: [], range: NSRange(location: 0, length: ns.length)),
                   am.numberOfRanges >= 2 {
                    pendingAudioGroup = ns.substring(with: am.range(at: 1))
                } else {
                    pendingAudioGroup = nil
                }
                expectUri = true
            } else if !line.hasPrefix("#") && expectUri {
                let abs = resolveRelative(line, parsedBase: parsedBase)
                if (abs.hasPrefix("http://") || abs.hasPrefix("https://"))
                    && (pendingH > bestH || (pendingH == bestH && pendingBw > bestBw)) {
                    bestH = pendingH
                    bestBw = pendingBw
                    bestUrl = abs
                    bestAudioGroup = pendingAudioGroup
                }
                expectUri = false
            }
        }
        return (bestUrl, bestAudioGroup)
    }

    static func pickBestHlsVariantUrl(_ masterText: String, baseUrl: String) -> String? {
        return pickBestHlsVariant(masterText, baseUrl: baseUrl).url
    }

    static func pickDefaultHlsAudioUrl(_ masterText: String, baseUrl: String) -> String? {
        guard masterText.range(of: "#EXT-X-MEDIA:", options: .caseInsensitive) != nil else { return nil }
        let parsedBase = URL(string: baseUrl)
        let preferredGroup = pickBestHlsVariant(masterText, baseUrl: baseUrl).audioGroup
        let lines = Self.splitLines(masterText).map {
            $0.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let scanGroup: (String?) -> String? = { targetGroup in
            var autoselectFallback: String?
            var firstFallback: String?
            for line in lines {
                let upper = line.uppercased()
                guard upper.hasPrefix("#EXT-X-MEDIA:"), upper.contains("TYPE=AUDIO") else { continue }
                let ns = line as NSString
                let fullRange = NSRange(location: 0, length: ns.length)
                if let targetGroup = targetGroup {
                    guard let gm = groupIdRegex?.firstMatch(in: line, options: [], range: fullRange),
                          gm.numberOfRanges >= 2,
                          ns.substring(with: gm.range(at: 1)) == targetGroup else { continue }
                }
                guard let m = uriRegex?.firstMatch(in: line, options: [], range: fullRange),
                      m.numberOfRanges >= 2 else { continue }
                let abs = resolveRelative(ns.substring(with: m.range(at: 1)), parsedBase: parsedBase)
                guard abs.hasPrefix("http://") || abs.hasPrefix("https://") else { continue }
                if upper.contains("DEFAULT=YES") { return abs }
                if autoselectFallback == nil && upper.contains("AUTOSELECT=YES") { autoselectFallback = abs }
                if firstFallback == nil { firstFallback = abs }
            }
            return autoselectFallback ?? firstFallback
        }
        if let group = preferredGroup, !group.isEmpty, let matched = scanGroup(group) {
            return matched
        }
        return scanGroup(nil)
    }

    static func extractVodSegments(_ text: String, baseUrl: String) -> (initUrl: String?, segUrls: [String]) {
        let parsedBase = URL(string: baseUrl)
        var initUrl: String?
        var segUrls: [String] = []
        for raw in Self.splitLines(text) {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            if line.hasPrefix("#") {
                let upper = line.uppercased()
                if initUrl == nil && upper.hasPrefix("#EXT-X-MAP:") && !upper.contains("BYTERANGE=") {
                    let ns = line as NSString
                    if let m = uriRegex?.firstMatch(in: line, options: [], range: NSRange(location: 0, length: ns.length)),
                       m.numberOfRanges >= 2 {
                        let abs = resolveRelative(ns.substring(with: m.range(at: 1)), parsedBase: parsedBase)
                        if abs.hasPrefix("http://") || abs.hasPrefix("https://") { initUrl = abs }
                    }
                }
                continue
            }
            let abs = resolveRelative(line, parsedBase: parsedBase)
            if abs.hasPrefix("http://") || abs.hasPrefix("https://") {
                segUrls.append(abs)
                if segUrls.count >= maxNextSegEntries { break }
            }
        }
        return (initUrl, segUrls)
    }

    private static func resolveRelative(_ rel: String, parsedBase: URL?) -> String {
        if rel.hasPrefix("http://") || rel.hasPrefix("https://") { return rel }
        guard let baseUrl = parsedBase,
              let abs = URL(string: rel, relativeTo: baseUrl)?.absoluteURL else {
            return rel
        }
        return abs.absoluteString
    }

    private static func proxyLinkPrecomputed(
        proxyPrefix: String,
        targetUrl: String,
        baseHost: String,
        ck: String,
        tailNoCk: String,
        tailWithCk: String
    ) -> String {
        let useCk = !ck.isEmpty && !sameHostCookie(targetUrl: targetUrl, baseHost: baseHost, ck: ck).isEmpty
        return proxyPrefix + encodeQueryValue(targetUrl) + (useCk ? tailWithCk : tailNoCk)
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

    fileprivate static func rootDomainOf(_ host: String) -> String {
        let clean = host.trimmingCharacters(in: CharacterSet(charactersIn: ". ")).lowercased()
        if clean.isEmpty || clean.contains(":") { return "" }
        var addr4 = in_addr()
        if inet_pton(AF_INET, clean, &addr4) == 1 { return "" }
        let labels = clean.split(separator: ".")
        guard labels.count >= 2 else { return "" }
        let tld = String(labels[labels.count - 1])
        let sld = String(labels[labels.count - 2])
        let multiPartSlds: Set<String> = ["co", "com", "net", "org", "gov", "edu", "ac", "ne", "or", "go"]
        if labels.count >= 3 && tld.count == 2 && multiPartSlds.contains(sld) {
            return "\(labels[labels.count - 3]).\(sld).\(tld)"
        }
        return "\(sld).\(tld)"
    }

    fileprivate static func sameHostCookie(targetUrl: String, baseHost: String, ck: String) -> String {
        if ck.isEmpty || baseHost.isEmpty { return "" }
        let h = hostOf(targetUrl)
        if h.isEmpty { return "" }
        if h == baseHost || h.hasSuffix("." + baseHost) || baseHost.hasSuffix("." + h) {
            return ck
        }
        let rootA = rootDomainOf(baseHost)
        let rootB = rootDomainOf(h)
        return (!rootA.isEmpty && rootA == rootB) ? ck : ""
    }

    private static func sanitizeHeader(_ val: String) -> String {
        var hasControl = false
        for scalar in val.unicodeScalars {
            let v = scalar.value
            if v == 13 || v == 10 || v == 0 { hasControl = true; break }
        }
        if !hasControl {
            let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.count == val.count ? val : trimmed
        }
        var out = ""
        out.reserveCapacity(val.count)
        for scalar in val.unicodeScalars {
            let v = scalar.value
            if v == 13 || v == 10 || v == 0 {
                out.append(" ")
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private enum ByteRangeParse {
        case single(start: Int, end: Int)
        case unsatisfiable
        case unsupported
    }

    private static func parseSingleByteRange(_ header: String, totalLength: Int) -> ByteRangeParse {
        guard totalLength > 0 else { return .unsupported }
        let trimmed = header.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        guard lower.hasPrefix("bytes="), !lower.contains(",") else { return .unsupported }
        let spec = String(trimmed.dropFirst(6)).trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2 else { return .unsupported }
        let startStr = parts[0].trimmingCharacters(in: .whitespaces)
        let endStr = parts[1].trimmingCharacters(in: .whitespaces)
        if startStr.isEmpty {
            guard !endStr.isEmpty, let suffixLen = Int(endStr), suffixLen > 0 else { return .unsupported }
            let start = max(0, totalLength - suffixLen)
            return .single(start: start, end: totalLength - 1)
        }
        guard let start = Int(startStr), start >= 0 else { return .unsupported }
        if start >= totalLength {
            return .unsatisfiable
        }
        if endStr.isEmpty {
            return .single(start: start, end: totalLength - 1)
        }
        guard let rawEnd = Int(endStr), rawEnd >= start else { return .unsupported }
        return .single(start: start, end: min(rawEnd, totalLength - 1))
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
        case 416: return "Range Not Satisfiable"
        case 431: return "Request Header Fields Too Large"
        case 502: return "Bad Gateway"
        case 503: return "Service Unavailable"
        default: return "OK"
        }
    }

    private static let publicCorsHeaders =
        "Access-Control-Allow-Origin: *\r\n"
        + "Access-Control-Allow-Private-Network: true\r\n"
        + "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n"
        + "Access-Control-Allow-Headers: *\r\n"
        + "Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n"

    private static func resolveTrustedLocalOrigin(_ rawOrigin: String?) -> String? {
        guard let raw = rawOrigin?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        guard !containsControlScalar(raw) else { return nil }
        let lower = raw.lowercased()
        if lower == "capacitor://localhost" || lower == "ionic://localhost" {
            return raw
        }
        guard let comps = URLComponents(string: raw),
              let scheme = comps.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = comps.host?.lowercased(),
              host == "localhost" || host == "127.0.0.1",
              comps.path.isEmpty || comps.path == "/",
              comps.query == nil,
              comps.fragment == nil,
              comps.user == nil,
              comps.password == nil else {
            return nil
        }
        if let port = comps.port {
            return "\(scheme)://\(host):\(port)"
        }
        return "\(scheme)://\(host)"
    }

    private static func buildCorsHeaders(allowPublicCors: Bool, trustedOrigin: String?) -> String {
        if allowPublicCors {
            return publicCorsHeaders
        }
        if let origin = trustedOrigin, !origin.isEmpty {
            return "Access-Control-Allow-Origin: \(sanitizeHeader(origin))\r\n"
                + "Access-Control-Allow-Private-Network: true\r\n"
                + "Vary: Origin\r\n"
                + "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n"
                + "Access-Control-Allow-Headers: *\r\n"
                + "Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n"
        }
        return "Vary: Origin\r\n"
    }

    fileprivate static func resolveAcceptRanges(
        status: Int,
        clientRange: String,
        upstreamAcceptRanges: String,
        contentRange: String,
        contentLength: Int64
    ) -> String {
        let ar = upstreamAcceptRanges.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if ar == "none" { return "none" }
        if status == 206 || !contentRange.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "bytes" }
        if !clientRange.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && status == 200 { return "none" }
        if ar == "bytes" && contentLength > 0 { return "bytes" }
        return "none"
    }

    fileprivate static func buildStreamResponseHeaders(
        status: Int,
        contentType: String,
        contentRange: String,
        acceptRanges: String,
        contentLength: Int64,
        allowPublicCors: Bool = true,
        trustedOrigin: String? = nil
    ) -> Data {
        var hdr = "HTTP/1.1 \(status) \(reasonPhrase(status))\r\n"
        hdr += buildCorsHeaders(allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin)
        hdr += "Connection: close\r\n"
        if !contentType.isEmpty { hdr += "Content-Type: \(sanitizeHeader(contentType))\r\n" }
        if !contentRange.isEmpty { hdr += "Content-Range: \(sanitizeHeader(contentRange))\r\n" }
        hdr += "Accept-Ranges: \(acceptRanges.isEmpty ? "none" : sanitizeHeader(acceptRanges))\r\n"
        hdr += "Cache-Control: \(status >= 400 ? "no-store" : "private, max-age=300")\r\n"
        if contentLength >= 0 { hdr += "Content-Length: \(contentLength)\r\n" }
        hdr += "\r\n"
        return Data(hdr.utf8)
    }

    private static func sendOptionsAndClose(conn: NWConnection, allowPublicCors: Bool, trustedOrigin: String?) {
        let hdr = "HTTP/1.1 204 No Content\r\n"
            + buildCorsHeaders(allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin)
            + "Access-Control-Max-Age: 86400\r\n"
            + "Connection: close\r\n\r\n"
        conn.send(content: Data(hdr.utf8), contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
            conn.cancel()
        })
    }

    fileprivate static func sendJsonAndClose(
        conn: NWConnection,
        status: Int,
        json: String,
        allowPublicCors: Bool = true,
        trustedOrigin: String? = nil
    ) {
        sendPayloadAndClose(
            conn: conn,
            method: "GET",
            status: status,
            contentType: "application/json; charset=utf-8",
            cacheControl: "no-store",
            body: Data(json.utf8),
            allowPublicCors: allowPublicCors,
            trustedOrigin: trustedOrigin
        )
    }

    fileprivate static func sendPayloadAndClose(
        conn: NWConnection,
        method: String,
        status: Int,
        contentType: String,
        cacheControl: String,
        body: Data,
        allowPublicCors: Bool = true,
        trustedOrigin: String? = nil,
        acceptRanges: String = "none"
    ) {
        var hdr = "HTTP/1.1 \(status) \(reasonPhrase(status))\r\n"
        hdr += buildCorsHeaders(allowPublicCors: allowPublicCors, trustedOrigin: trustedOrigin)
        hdr += "Content-Type: \(sanitizeHeader(contentType))\r\n"
        hdr += "Cache-Control: \(sanitizeHeader(cacheControl))\r\n"
        hdr += "Accept-Ranges: \(sanitizeHeader(acceptRanges))\r\n"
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
