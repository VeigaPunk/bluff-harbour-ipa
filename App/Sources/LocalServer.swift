import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

/// Serves the bundled web game (BluffHarbour.app/Web/) read-only over loopback HTTP at http://127.0.0.1:<port>/.
///
/// Why HTTP and not a WKURLSchemeHandler: the page's src/net.js lobbySupported() needs an http(s) origin for lobbies,
/// and http://127.0.0.1 is a secure context in WebKit (ES modules, WebRTC, clipboard). This plays the part of the
/// Android app's WebViewAssetLoader: bundled files only, and a missing file is a 404, never a network request.
///
/// Plain POSIX sockets, so the same file runs and is checked on Linux. Port policy: 48211, or 48212-48219 when it is
/// taken. The port in use is remembered and tried first on the next start, because the origin (and with it
/// localStorage: settings, record, lobby rejoin secret) includes the port.
///
/// Threading: `port`, `onReady` and the listening socket's bookkeeping belong to the main queue. Accepting runs on a
/// serial queue, each connection on a concurrent one (one request, one response, then close).
final class LocalServer {
    static let ports: ClosedRange<UInt16> = 48211...48219
    private static let portKey = "BHServerPort"
    private static let maxHeaderBytes = 16 * 1024
    private static let headerEnd = Data("\r\n\r\n".utf8)
    private static let contentTypes: [String: String] = [
        "html": "text/html; charset=utf-8",
        "js": "text/javascript; charset=utf-8",
        "mjs": "text/javascript; charset=utf-8",
        "css": "text/css; charset=utf-8",
        "json": "application/json",
        "map": "application/json",
        "mp3": "audio/mpeg",
        "ogg": "audio/ogg",
        "woff2": "font/woff2",
        "woff": "font/woff",
        "txt": "text/plain; charset=utf-8",
        "svg": "image/svg+xml",
        "png": "image/png",
        "ico": "image/x-icon",
    ]

    /// Main queue: the server listens on this port (after the first start and after every restart).
    var onReady: ((UInt16) -> Void)?
    /// Main queue: the port being listened on, nil while (re)starting.
    private(set) var port: UInt16?

    private let root: URL
    private let rootPrefix: String
    private let acceptQueue = DispatchQueue(label: "io.github.veigapunk.bluffharbour.http.accept")
    private let connectionQueue = DispatchQueue(label: "io.github.veigapunk.bluffharbour.http.connection",
                                                attributes: .concurrent)

    // Main queue only.
    private var listening: Listening?
    private var generation = 0
    private var probing = false

    /// One listening socket and the dispatch source accepting on it. A watched descriptor must stay open until its
    /// source is cancelled, so the cancel handler closes it and then runs `afterClose`.
    private final class Listening {
        let fd: Int32
        let port: UInt16
        let source: DispatchSourceRead
        var afterClose: (() -> Void)?
        /// Accept queue only: events in a row whose accept failed with ECONNABORTED.
        var abortedInARow = 0

        init(fd: Int32, port: UInt16, source: DispatchSourceRead) {
            self.fd = fd
            self.port = port
            self.source = source
        }
    }

    init(root: URL) {
        self.root = root.standardizedFileURL.resolvingSymlinksInPath()
        rootPrefix = self.root.path + "/"
    }

    // MARK: - Listening (main queue)

    /// (Re)starts listening, trying the remembered port first. Binding is synchronous: when a port is free, `port` is
    /// set on return and `onReady` follows on the main queue.
    func start() {
        generation += 1
        let saved = UInt16(clamping: UserDefaults.standard.integer(forKey: Self.portKey))
        let preferred = Self.ports.contains(saved) ? saved : Self.ports.lowerBound
        stopListening { [weak self] in
            self?.bindFirstFree(preferring: preferred)
        }
    }

    /// After returning to the foreground: iOS can reclaim the sockets of a suspended app, leaving a listening
    /// descriptor that never accepts again. Test-connects to the port (off the main queue) and, when that fails,
    /// closes the socket and listens again on the same port so the page keeps its origin.
    func ensureRunning() {
        guard let current = listening else {
            start()
            return
        }
        guard !probing else { return }
        probing = true
        let port = current.port
        // Holds the server for at most the probe's 1.5 s.
        DispatchQueue.global(qos: .userInitiated).async {
            let ok = LocalServer.canConnect(port: port)
            DispatchQueue.main.async {
                self.probeFinished(current, ok: ok)
            }
        }
    }

    private func probeFinished(_ current: Listening, ok: Bool) {
        probing = false
        if ok {
            Log.notice("http: port \(current.port) still accepts connections")
        } else if listening === current {
            Log.notice("http: port \(current.port) no longer accepts connections; restarting the listener")
            relisten(current)
        }
    }

    /// Closes `current` and binds again, its own port first.
    private func relisten(_ current: Listening) {
        guard listening === current else { return }
        generation += 1
        stopListening { [weak self] in
            self?.bindFirstFree(preferring: current.port)
        }
    }

    /// Cancels the current source; `next` runs on the main queue once its socket is closed (at once when there is
    /// none), so the same port can be bound again.
    private func stopListening(then next: @escaping () -> Void) {
        guard let current = listening else {
            next()
            return
        }
        listening = nil
        port = nil
        current.afterClose = { DispatchQueue.main.async(execute: next) }
        current.source.cancel()
    }

    private func bindFirstFree(preferring preferred: UInt16) {
        guard listening == nil else { return }
        for candidate in [preferred] + Self.ports.filter({ $0 != preferred }) {
            let (fd, error) = Self.openListener(port: candidate)
            guard fd >= 0 else {
                Log.notice("http: bind 127.0.0.1:\(candidate) failed: errno \(error) (\(String(cString: strerror(error))))")
                continue
            }
            Log.notice("http: listening on 127.0.0.1:\(candidate)")
            listening = makeListening(fd: fd, port: candidate)
            port = candidate
            UserDefaults.standard.set(Int(candidate), forKey: Self.portKey)
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.port == candidate else { return }
                self.onReady?(candidate)
            }
            return
        }
        Log.notice("http: no free port in \(Self.ports.lowerBound)-\(Self.ports.upperBound); retrying in 1 s")
        let scheduled = generation
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self = self, self.generation == scheduled else { return }
            self.bindFirstFree(preferring: preferred)
        }
    }

    private func makeListening(fd: Int32, port: UInt16) -> Listening {
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: acceptQueue)
        let current = Listening(fd: fd, port: port, source: source)
        source.setEventHandler { [weak self, weak current] in
            guard let self = self, let current = current else { return }
            self.acceptPending(on: current)
        }
        // Holds `current` until the source is done with it; GCD releases the handlers after cancellation.
        source.setCancelHandler {
            close(current.fd)
            current.afterClose?()
            current.afterClose = nil
        }
        source.resume()
        return current
    }

    // MARK: - Accepting (accept queue)

    private func acceptPending(on current: Listening) {
        while true {
            let client = accept(current.fd, nil, nil)
            if client >= 0 {
                current.abortedInARow = 0
                Self.configureConnection(client)
                connectionQueue.async { [weak self] in
                    guard let self = self else {
                        close(client)
                        return
                    }
                    self.serve(client)
                }
                continue
            }
            let error = errno
            if error == EINTR { continue }
            if error == EAGAIN || error == EWOULDBLOCK { return }
            // A client that gave up before accept: wait for the next event. A socket that only ever says so is dead.
            if error == ECONNABORTED {
                current.abortedInARow += 1
                if current.abortedInARow < 32 { return }
            }
            Log.notice("http: accept on port \(current.port) failed: errno \(error) (\(String(cString: strerror(error)))); restarting the listener")
            DispatchQueue.main.async { [weak self] in
                self?.relisten(current)
            }
            return
        }
    }

    // MARK: - Connections (connection queue)

    /// One request, one response, then close. A request body is never read.
    private func serve(_ fd: Int32) {
        defer {
            shutdown(fd, Int32(SHUT_WR))
            close(fd)
        }
        guard let head = Self.readHead(fd) else { return }
        let response = head.isEmpty ? Self.plain(431) : reply(to: head)
        // "\r\n" is one Character in Swift, so split on the string, not on characters.
        let requestLine = head.isEmpty ? "(header over \(Self.maxHeaderBytes) bytes)"
            : String((head.components(separatedBy: "\r\n").first ?? "").prefix(300))
        if Self.writeAll(fd, response.data) {
            Log.notice("http: \(requestLine) -> \(response.status), \(response.data.count) bytes")
        } else {
            let error = errno
            Log.notice("http: \(requestLine) -> \(response.status), write failed: errno \(error)")
        }
    }

    /// The request head up to "\r\n\r\n", however the bytes are split; "" when it outgrows the cap; nil when the
    /// peer closed, timed out or failed first.
    private static func readHead(_ fd: Int32) -> String? {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 8192)
        while true {
            let count = recv(fd, &chunk, chunk.count, 0)
            if count > 0 {
                buffer.append(contentsOf: chunk[0..<count])
                if let end = buffer.range(of: headerEnd) {
                    guard end.lowerBound - buffer.startIndex <= maxHeaderBytes else { return "" }
                    return String(decoding: buffer[buffer.startIndex..<end.lowerBound], as: UTF8.self)
                }
                if buffer.count > maxHeaderBytes { return "" }
            } else if count < 0 && errno == EINTR {
                continue
            } else {
                return nil
            }
        }
    }

    /// Writes all of `data`, across partial writes and interruptions.
    private static func writeAll(_ fd: Int32, _ data: Data) -> Bool {
        data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) -> Bool in
            guard var next = bytes.baseAddress else { return true }
            var left = bytes.count
            while left > 0 {
                let written = send(fd, next, left, sendFlags)
                if written > 0 {
                    next = next.advanced(by: written)
                    left -= written
                } else if written < 0 && errno == EINTR {
                    continue
                } else {
                    return false
                }
            }
            return true
        }
    }

    // MARK: - Sockets

    #if canImport(Darwin)
    private static let streamSocket = SOCK_STREAM
    private static let sendFlags: Int32 = 0
    #else
    private static let streamSocket = Int32(SOCK_STREAM.rawValue)
    private static let sendFlags = Int32(MSG_NOSIGNAL)
    #endif

    /// A non-blocking socket listening on 127.0.0.1:`port`, or -1 and the errno.
    private static func openListener(port: UInt16) -> (fd: Int32, error: Int32) {
        let fd = socket(AF_INET, streamSocket, 0)
        guard fd >= 0 else { return (-1, errno) }
        var one: Int32 = 1
        // Rebinding our own port right after its previous socket closed (TIME_WAIT) must not fail.
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
        let address = loopback(port: port)
        let bound = withUnsafePointer(to: address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0, listen(fd, 64) == 0 else {
            let error = errno
            close(fd)
            return (-1, error)
        }
        let flags = fcntl(fd, F_GETFL)
        guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else {
            let error = errno
            close(fd)
            return (-1, error)
        }
        return (fd, 0)
    }

    /// A connection blocks (macOS hands accepted sockets the listener's O_NONBLOCK) with a 10 s limit per read and
    /// write, and never raises SIGPIPE.
    private static func configureConnection(_ fd: Int32) {
        let flags = fcntl(fd, F_GETFL)
        if flags >= 0 { _ = fcntl(fd, F_SETFL, flags & ~O_NONBLOCK) }
        var timeout = timeval(tv_sec: 10, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        #if canImport(Darwin)
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        #endif
    }

    /// Whether 127.0.0.1:`port` accepts a connection within 1.5 s. Blocks: call it off the main queue.
    private static func canConnect(port: UInt16) -> Bool {
        let fd = socket(AF_INET, streamSocket, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        #if canImport(Darwin)
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        #endif
        let flags = fcntl(fd, F_GETFL)
        guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else { return false }
        let address = loopback(port: port)
        let connected = withUnsafePointer(to: address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        if connected == 0 { return true }
        guard errno == EINPROGRESS else { return false }
        var waiter = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
        guard poll(&waiter, 1, 1500) == 1 else { return false }
        var error: Int32 = 0
        var length = socklen_t(MemoryLayout<Int32>.size)
        guard getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &length) == 0 else { return false }
        return error == 0
    }

    private static func loopback(port: UInt16) -> sockaddr_in {
        var address = sockaddr_in()
        #if canImport(Darwin)
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        #endif
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr = in_addr(s_addr: UInt32(0x7F00_0001).bigEndian)
        return address
    }

    // MARK: - HTTP

    struct Response {
        let status: Int
        let data: Data
    }

    private func reply(to head: String) -> Response {
        let lines = head.components(separatedBy: "\r\n")
        let request = lines[0].split(separator: " ")
        guard request.count == 3, request[2].hasPrefix("HTTP/1.") else { return Self.plain(400) }
        let method = request[0]
        guard method == "GET" || method == "HEAD" else { return Self.plain(405, extra: "Allow: GET, HEAD\r\n") }
        let withBody = method == "GET"
        guard let file = resolve(String(request[1])),
              let data = try? Data(contentsOf: file, options: .alwaysMapped)
        else { return Self.plain(404, withBody: withBody) }

        var rangeHeader: String?
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            if line[..<colon].trimmingCharacters(in: .whitespaces).lowercased() == "range" {
                rangeHeader = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            }
        }

        let size = data.count
        let type = Self.contentTypes[file.pathExtension.lowercased()] ?? "application/octet-stream"
        var status = 200
        var extra = ""
        var body = data
        switch Self.byteRange(rangeHeader, size: size) {
        case .whole:
            break
        case .unsatisfiable:
            return Self.plain(416, extra: "Content-Range: bytes */\(size)\r\n", withBody: withBody)
        case .part(let first, let last):
            status = 206
            extra = "Content-Range: bytes \(first)-\(last)/\(size)\r\n"
            body = data.subdata(in: (data.startIndex + first)..<(data.startIndex + last + 1))
        }
        var out = Self.head(status, type: type, length: body.count, extra: extra)
        if withBody { out.append(body) }
        return Response(status: status, data: out)
    }

    /// The bundled file for a request target, or nil: query and fragment ignored, percent-decoded, "/" and any
    /// directory path mean its index.html, and nothing outside Web/ ("..", symlinks out) is ever served.
    private func resolve(_ target: String) -> URL? {
        guard target.hasPrefix("/") else { return nil }
        let rawPath = String(target.prefix { $0 != "?" && $0 != "#" })
        guard let path = rawPath.removingPercentEncoding, !path.contains("\0"), !path.contains("\\") else { return nil }
        var parts = path.split(separator: "/").map(String.init)
        guard !parts.contains(where: { $0 == ".." || $0 == "." }) else { return nil }
        if path.hasSuffix("/") { parts.append("index.html") }
        var url = root
        for part in parts { url.appendPathComponent(part) }
        let resolved = url.standardizedFileURL.resolvingSymlinksInPath()
        guard resolved.path.hasPrefix(rootPrefix) else { return nil }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: resolved.path, isDirectory: &isDirectory),
              !isDirectory.boolValue
        else { return nil }
        return resolved
    }

    enum ByteRange: Equatable {
        case whole
        case part(Int, Int)
        case unsatisfiable
    }

    /// One "bytes=a-b", "bytes=a-" or "bytes=-n" range (WebKit's media loader asks for these). A missing, malformed
    /// or multi-range header means the whole file, as RFC 9110 allows.
    static func byteRange(_ value: String?, size: Int) -> ByteRange {
        guard let value = value, value.lowercased().hasPrefix("bytes=") else { return .whole }
        let spec = value.dropFirst(6).trimmingCharacters(in: .whitespaces)
        guard !spec.contains(","), let dash = spec.firstIndex(of: "-") else { return .whole }
        let first = spec[..<dash].trimmingCharacters(in: .whitespaces)
        let last = spec[spec.index(after: dash)...].trimmingCharacters(in: .whitespaces)
        if first.isEmpty {
            guard let suffix = Int(last), suffix >= 0 else { return .whole }
            guard suffix > 0, size > 0 else { return .unsatisfiable }
            return .part(max(0, size - suffix), size - 1)
        }
        guard let start = Int(first), start >= 0 else { return .whole }
        var end = size - 1
        if !last.isEmpty {
            guard let requested = Int(last), requested >= start else { return .whole }
            end = min(requested, size - 1)
        }
        guard start < size else { return .unsatisfiable }
        return .part(start, end)
    }

    private static let reasons = [
        200: "OK", 206: "Partial Content", 400: "Bad Request", 404: "Not Found", 405: "Method Not Allowed",
        416: "Range Not Satisfiable", 431: "Request Header Fields Too Large",
    ]

    private static func head(_ status: Int, type: String, length: Int, extra: String = "") -> Data {
        Data(("HTTP/1.1 \(status) \(reasons[status] ?? "")\r\n"
            + "Content-Type: \(type)\r\n"
            + "Content-Length: \(length)\r\n"
            + extra
            + "Accept-Ranges: bytes\r\n"
            + "Cache-Control: no-cache\r\n"
            + "X-Content-Type-Options: nosniff\r\n"
            + "Connection: close\r\n\r\n").utf8)
    }

    private static func plain(_ status: Int, extra: String = "", withBody: Bool = true) -> Response {
        let body = Data("\(status) \(reasons[status] ?? "")\n".utf8)
        var out = head(status, type: "text/plain; charset=utf-8", length: body.count, extra: extra)
        if withBody { out.append(body) }
        return Response(status: status, data: out)
    }
}
