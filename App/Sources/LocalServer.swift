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
/// Connections are kept alive and event-driven: every socket is non-blocking and watched by dispatch sources on one
/// serial queue, so a stalled client holds a descriptor, never a thread. A body is sent from the file in 64 KiB pieces
/// through one shared buffer, so no response is ever held in memory whole. Files carry a content-hash ETag with
/// `Cache-Control: no-cache`: WebKit revalidates each page load and gets 304s, and a file an app update changed can
/// never be served from its cache.
///
/// Threading: `port`, `onReady` and the listening socket's bookkeeping belong to the main queue. Accepting and every
/// connection run on `queue`.
final class LocalServer {
    static let ports: ClosedRange<UInt16> = 48211...48219
    private static let portKey = "BHServerPort"
    private static let maxHeaderBytes = 16 * 1024
    /// Open connections at most; past it the one idle longest is closed (WebKit itself uses about six).
    private static let maxConnections = 64
    /// A connection with no progress for this long (no request, or a peer that stopped reading) is closed.
    private static let idleTimeout: UInt64 = 10_000_000_000
    private static let chunkSize = 64 * 1024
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
    private let queue = DispatchQueue(label: "io.github.veigapunk.bluffharbour.http")

    // Main queue only.
    private var listening: Listening?
    private var generation = 0
    private var probing = false

    // `queue` only.
    private var connections: [ObjectIdentifier: Connection] = [:]
    /// ETag by file path: the files are part of the signed bundle, so a hash taken once holds for the server's life.
    private var etags: [String: String] = [:]
    /// Response head and file bytes go out through this one buffer, a piece at a time.
    private let buffer = UnsafeMutableRawPointer.allocate(byteCount: chunkSize, alignment: 16)

    /// One listening socket and the dispatch source accepting on it. A watched descriptor must stay open until its
    /// source is cancelled, so the cancel handler closes it and then runs `afterClose`.
    private final class Listening {
        let fd: Int32
        let port: UInt16
        let source: DispatchSourceRead
        var afterClose: (() -> Void)?
        /// `queue` only: events in a row whose accept failed with ECONNABORTED.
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

    deinit {
        buffer.deallocate()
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
            Log.debug("http: port \(current.port) still accepts connections")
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
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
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

    // MARK: - Accepting (queue)

    private func acceptPending(on current: Listening) {
        while true {
            let client = accept(current.fd, nil, nil)
            if client >= 0 {
                current.abortedInARow = 0
                guard Self.configureConnection(client) else {
                    close(client)
                    continue
                }
                adopt(client)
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

    // MARK: - Connections (queue)

    /// One client socket: its request bytes, the response being sent, and the sources watching it. The sources'
    /// handlers hold it until they are cancelled; the descriptor is closed once every source on it is.
    private final class Connection {
        let fd: Int32
        var readSource: DispatchSourceRead?
        var writeSource: DispatchSourceWrite?
        var timer: DispatchSourceTimer?
        var liveSources = 0
        var finished = false
        var readPaused = false
        /// Received bytes not yet answered (the start of the next request).
        var input = Data()
        /// Uptime (ns) of the last progress, for the idle timeout and for choosing whom to close at the cap.
        var lastActive = DispatchTime.now().uptimeNanoseconds
        // The response being sent: its head, then `fileLeft` bytes of `file` from `fileOffset`.
        var head = Data()
        var headSent = 0
        var file: Int32 = -1
        var fileOffset: off_t = 0
        var fileLeft = 0
        var closeAfter = false
        var summary = ""
        var status = 0

        init(fd: Int32) {
            self.fd = fd
        }

        var sending: Bool { headSent < head.count || fileLeft > 0 }
    }

    private func adopt(_ fd: Int32) {
        let connection = Connection(fd: fd)
        connections[ObjectIdentifier(connection)] = connection
        if connections.count > Self.maxConnections,
           let idle = connections.values.filter({ $0 !== connection }).min(by: { $0.lastActive < $1.lastActive }) {
            Log.debug("http: \(connections.count) connections; closing the one idle longest")
            finish(idle)
        }
        let read = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        read.setEventHandler { [weak self] in
            self?.receive(connection)
        }
        read.setCancelHandler { [weak self] in
            self?.sourceCancelled(connection)
        }
        connection.readSource = read
        connection.liveSources += 1
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.setEventHandler { [weak self] in
            self?.checkIdle(connection)
        }
        timer.schedule(deadline: .now() + .nanoseconds(Int(Self.idleTimeout)))
        connection.timer = timer
        read.resume()
        timer.resume()
    }

    private func touch(_ connection: Connection) {
        connection.lastActive = DispatchTime.now().uptimeNanoseconds
    }

    private func checkIdle(_ connection: Connection) {
        guard !connection.finished else { return }
        let idle = DispatchTime.now().uptimeNanoseconds &- connection.lastActive
        if idle >= Self.idleTimeout {
            if connection.sending {
                Log.notice("http: \(connection.summary) -> \(connection.status), peer stopped reading; closed")
            }
            finish(connection)
        } else {
            connection.timer?.schedule(deadline: .now() + .nanoseconds(Int(Self.idleTimeout - idle)))
        }
    }

    /// Reads what has arrived, then answers every complete request in it (one at a time).
    private func receive(_ connection: Connection) {
        guard !connection.finished else { return }
        while true {
            let count = recv(connection.fd, buffer, Self.chunkSize, 0)
            if count > 0 {
                connection.input.append(buffer.assumingMemoryBound(to: UInt8.self), count: count)
                touch(connection)
                if connection.input.count > Self.maxHeaderBytes + Self.headerEnd.count { break }
                continue
            }
            if count < 0 && errno == EINTR { continue }
            if count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) { break }
            // The peer closed (between requests, as keep-alive clients do) or the socket failed.
            finish(connection)
            return
        }
        answerNext(connection)
    }

    /// Starts the response to the next complete request in `input`, if there is one.
    private func answerNext(_ connection: Connection) {
        let input = connection.input
        let window = input.prefix(Self.maxHeaderBytes + Self.headerEnd.count)
        guard let end = window.range(of: Self.headerEnd) else {
            if input.count > Self.maxHeaderBytes {
                connection.summary = "(header over \(Self.maxHeaderBytes) bytes)"
                refuse(connection, 431, closeAfter: true)
                pump(connection)
            }
            return
        }
        let head = String(decoding: input[input.startIndex..<end.lowerBound], as: UTF8.self)
        connection.input = input.count == end.upperBound - input.startIndex ? Data() : Data(input[end.upperBound...])
        // "\r\n" is one Character in Swift, so split on the string, not on characters.
        let lines = head.components(separatedBy: "\r\n")
        connection.summary = String(lines[0].prefix(300))
        respond(connection, lines)
        pump(connection)
    }

    /// Sends what the socket takes now; arms a write source when it is full. When the response is out, waits for the
    /// next request or closes.
    private func pump(_ connection: Connection) {
        guard !connection.finished else { return }
        while connection.sending {
            // Head and body share one piece so a small response is one segment.
            let headPart = min(connection.head.count - connection.headSent, Self.chunkSize)
            if headPart > 0 {
                connection.head.withUnsafeBytes { bytes in
                    buffer.copyMemory(from: bytes.baseAddress!.advanced(by: connection.headSent), byteCount: headPart)
                }
            }
            var filePart = 0
            if connection.fileLeft > 0 && headPart < Self.chunkSize {
                let wanted = min(connection.fileLeft, Self.chunkSize - headPart)
                let got = pread(connection.file, buffer.advanced(by: headPart), wanted, connection.fileOffset)
                if got < 0 && errno == EINTR { continue }
                guard got > 0 else {
                    Log.notice("http: \(connection.summary) -> \(connection.status), file read failed: errno \(got < 0 ? errno : 0)")
                    finish(connection)
                    return
                }
                filePart = got
            }
            let written = send(connection.fd, buffer, headPart + filePart, Self.sendFlags)
            if written > 0 {
                touch(connection)
                let fromHead = min(written, headPart)
                connection.headSent += fromHead
                connection.fileOffset += off_t(written - fromHead)
                connection.fileLeft -= written - fromHead
                continue
            }
            let error = errno
            if written < 0 && error == EINTR { continue }
            if written < 0 && (error == EAGAIN || error == EWOULDBLOCK) {
                waitForRoom(connection)
                return
            }
            // A media request WebKit no longer needs is dropped mid-body as a matter of course.
            let line = "http: \(connection.summary) -> \(connection.status), write failed: errno \(error)"
            if error == EPIPE || error == ECONNRESET { Log.debug(line) } else { Log.notice(line) }
            finish(connection)
            return
        }
        responseSent(connection)
    }

    private func waitForRoom(_ connection: Connection) {
        guard connection.writeSource == nil else { return }
        let write = DispatchSource.makeWriteSource(fileDescriptor: connection.fd, queue: queue)
        write.setEventHandler { [weak self] in
            self?.pump(connection)
        }
        write.setCancelHandler { [weak self] in
            self?.sourceCancelled(connection)
        }
        connection.writeSource = write
        connection.liveSources += 1
        write.resume()
    }

    private func responseSent(_ connection: Connection) {
        let line = "http: \(connection.summary) -> \(connection.status)"
        // A missing file is routine (the game probes for optional tracks on every load); a malformed or refused
        // request is not.
        if connection.status >= 400 && connection.status != 404 { Log.notice(line) } else { Log.debug(line) }
        if let write = connection.writeSource {
            connection.writeSource = nil
            write.cancel()
        }
        closeFile(connection)
        connection.head = Data()
        connection.headSent = 0
        if connection.closeAfter {
            shutdown(connection.fd, Int32(SHUT_WR))
            finish(connection)
            return
        }
        if connection.readPaused {
            connection.readPaused = false
            connection.readSource?.resume()
        }
        // A request that arrived while this one was answered.
        if !connection.input.isEmpty { answerNext(connection) }
    }

    private func closeFile(_ connection: Connection) {
        if connection.file >= 0 {
            close(connection.file)
            connection.file = -1
        }
        connection.fileLeft = 0
    }

    /// Ends the connection: cancels its sources; the last cancel handler closes the socket.
    private func finish(_ connection: Connection) {
        guard !connection.finished else { return }
        connection.finished = true
        connections[ObjectIdentifier(connection)] = nil
        closeFile(connection)
        connection.timer?.cancel()
        if let read = connection.readSource {
            read.cancel()
            // A suspended source must be resumed to be released; cancelled, its handler never runs again.
            if connection.readPaused {
                connection.readPaused = false
                read.resume()
            }
        }
        connection.writeSource?.cancel()
    }

    private func sourceCancelled(_ connection: Connection) {
        connection.liveSources -= 1
        guard connection.finished, connection.liveSources == 0 else { return }
        close(connection.fd)
        connection.readSource = nil
        connection.writeSource = nil
        connection.timer = nil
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
        guard bound == 0, listen(fd, 64) == 0, setNonBlocking(fd) else {
            let error = errno
            close(fd)
            return (-1, error)
        }
        return (fd, 0)
    }

    private static func setNonBlocking(_ fd: Int32) -> Bool {
        let flags = fcntl(fd, F_GETFL)
        return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0
    }

    /// An accepted socket: non-blocking (Linux does not pass on the listener's flag), no SIGPIPE, no Nagle delay
    /// (every send is a whole response or a full piece).
    private static func configureConnection(_ fd: Int32) -> Bool {
        guard setNonBlocking(fd) else { return false }
        var one: Int32 = 1
        setsockopt(fd, Int32(IPPROTO_TCP), TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
        #if canImport(Darwin)
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        #endif
        return true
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
        guard setNonBlocking(fd) else { return false }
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

    // MARK: - HTTP (queue)

    /// Sets up the response to one request head (`lines`: request line, then header lines).
    private func respond(_ connection: Connection, _ lines: [String]) {
        let request = lines[0].split(separator: " ")
        guard request.count == 3, request[2].hasPrefix("HTTP/1.") else {
            return refuse(connection, 400, closeAfter: true)
        }
        let method = request[0]
        guard method == "GET" || method == "HEAD" else {
            return refuse(connection, 405, extra: "Allow: GET, HEAD\r\n", closeAfter: true)
        }
        let withBody = method == "GET"

        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            headers[name] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        // A request body is never read, so its connection cannot carry another request; nor can an HTTP/1.0 one.
        let closeAfter = request[2] == "HTTP/1.0" || headers["connection"]?.lowercased() == "close"
            || headers["transfer-encoding"] != nil || (headers["content-length"].flatMap { Int($0) } ?? 0) != 0

        guard let path = resolve(String(request[1])) else {
            return refuse(connection, 404, withBody: withBody, closeAfter: closeAfter)
        }
        let file = open(path, O_RDONLY | O_CLOEXEC)
        guard file >= 0 else {
            return refuse(connection, 404, withBody: withBody, closeAfter: closeAfter)
        }
        var info = stat()
        guard fstat(file, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
              let etag = etag(path, file: file, size: Int(info.st_size))
        else {
            close(file)
            return refuse(connection, 404, withBody: withBody, closeAfter: closeAfter)
        }
        let size = Int(info.st_size)
        let validators = "ETag: \(etag)\r\nCache-Control: no-cache\r\n"

        if let tags = headers["if-none-match"], Self.matches(tags, etag) {
            close(file)
            let head = "HTTP/1.1 304 Not Modified\r\n" + validators + Self.connectionHeader(closeAfter) + "\r\n"
            return prepare(connection, status: 304, head: Data(head.utf8), closeAfter: closeAfter)
        }

        // If-Range: the range applies only to the very file it names (we send no Last-Modified, so a date never does).
        let rangeHeader = headers["if-range"].map { $0 == etag } ?? true ? headers["range"] : nil
        let type = Self.contentTypes[(path as NSString).pathExtension.lowercased()] ?? "application/octet-stream"
        var status = 200
        var extra = validators
        var first = 0
        var length = size
        switch Self.byteRange(rangeHeader, size: size) {
        case .whole:
            break
        case .unsatisfiable:
            close(file)
            return refuse(connection, 416, extra: "Content-Range: bytes */\(size)\r\n", withBody: withBody,
                          closeAfter: closeAfter)
        case .part(let start, let last):
            status = 206
            extra += "Content-Range: bytes \(start)-\(last)/\(size)\r\n"
            first = start
            length = last - start + 1
        }
        let head = Self.head(status, type: type, length: length, extra: extra, closeAfter: closeAfter)
        guard withBody else {
            close(file)
            return prepare(connection, status: status, head: head, closeAfter: closeAfter)
        }
        prepare(connection, status: status, head: head, file: file, offset: first, length: length, closeAfter: closeAfter)
    }

    /// An error response: a short text body (none for HEAD) and no-store.
    private func refuse(_ connection: Connection, _ status: Int, extra: String = "", withBody: Bool = true,
                        closeAfter: Bool) {
        let body = "\(status) \(Self.reasons[status] ?? "")\n"
        var head = Self.head(status, type: "text/plain; charset=utf-8", length: body.utf8.count,
                             extra: extra + "Cache-Control: no-store\r\n", closeAfter: closeAfter)
        if withBody { head.append(contentsOf: Array(body.utf8)) }
        prepare(connection, status: status, head: head, closeAfter: closeAfter)
    }

    /// Makes `head`, then `length` bytes of `file` from `offset` (when given; the response owns and closes it), the
    /// connection's next response.
    private func prepare(_ connection: Connection, status: Int, head: Data, file: Int32 = -1, offset: Int = 0,
                         length: Int = 0, closeAfter: Bool) {
        connection.status = status
        connection.head = head
        connection.headSent = 0
        connection.file = file
        connection.fileOffset = off_t(offset)
        connection.fileLeft = length
        connection.closeAfter = closeAfter
        // No more requests are read until this one is answered.
        if !connection.readPaused {
            connection.readPaused = true
            connection.readSource?.suspend()
        }
    }

    /// The bundled file for a request target, or nil: query and fragment ignored, percent-decoded, "/" and any
    /// directory path mean its index.html, and nothing outside Web/ ("..", symlinks out) is ever served.
    private func resolve(_ target: String) -> String? {
        guard target.hasPrefix("/") else { return nil }
        let rawPath = String(target.prefix { $0 != "?" && $0 != "#" })
        guard let path = rawPath.removingPercentEncoding, !path.contains("\0"), !path.contains("\\") else { return nil }
        var parts = path.split(separator: "/").map(String.init)
        guard !parts.contains(where: { $0 == ".." || $0 == "." }) else { return nil }
        if path.hasSuffix("/") { parts.append("index.html") }
        var url = root
        for part in parts { url.appendPathComponent(part) }
        let resolved = url.standardizedFileURL.resolvingSymlinksInPath().path
        guard resolved.hasPrefix(rootPrefix) else { return nil }
        return resolved
    }

    /// A strong ETag from the file's content and size, hashed on first use and then remembered. The hash is FNV-1a
    /// over 64-bit words (bytes for a piece's tail): each step is a bijection of the state, so a file that differs in
    /// one place always gets a different tag.
    private func etag(_ path: String, file: Int32, size: Int) -> String? {
        if let known = etags[path] { return known }
        let prime: UInt64 = 0x100_0000_01b3
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        var offset: off_t = 0
        while Int(offset) < size {
            let got = pread(file, buffer, min(Self.chunkSize, size - Int(offset)), offset)
            if got < 0 && errno == EINTR { continue }
            guard got > 0 else { return nil }
            let bytes = UnsafeRawBufferPointer(start: buffer, count: got)
            let words = got / 8
            for index in 0..<words {
                hash = (hash ^ bytes.loadUnaligned(fromByteOffset: index * 8, as: UInt64.self)) &* prime
            }
            for byte in bytes[(words * 8)...] {
                hash = (hash ^ UInt64(byte)) &* prime
            }
            offset += off_t(got)
        }
        let tag = "\"" + String(hash, radix: 16) + "-" + String(size, radix: 16) + "\""
        etags[path] = tag
        return tag
    }

    /// Whether an If-None-Match list names `etag` (weak comparison, as RFC 9110 asks for this header) or is "*".
    static func matches(_ list: String, _ etag: String) -> Bool {
        list.split(separator: ",").contains { item in
            var tag = item.trimmingCharacters(in: .whitespaces)
            if tag == "*" { return true }
            if tag.hasPrefix("W/") { tag.removeFirst(2) }
            return tag == etag
        }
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
        200: "OK", 206: "Partial Content", 304: "Not Modified", 400: "Bad Request", 404: "Not Found",
        405: "Method Not Allowed", 416: "Range Not Satisfiable", 431: "Request Header Fields Too Large",
    ]

    private static func connectionHeader(_ closeAfter: Bool) -> String {
        closeAfter ? "Connection: close\r\n" : "Connection: keep-alive\r\n"
    }

    private static func head(_ status: Int, type: String, length: Int, extra: String = "", closeAfter: Bool) -> Data {
        Data(("HTTP/1.1 \(status) \(reasons[status] ?? "")\r\n"
            + "Content-Type: \(type)\r\n"
            + "Content-Length: \(length)\r\n"
            + extra
            + "Accept-Ranges: bytes\r\n"
            + "X-Content-Type-Options: nosniff\r\n"
            + connectionHeader(closeAfter) + "\r\n").utf8)
    }
}
