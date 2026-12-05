import Foundation
import Network

/// Serves the bundled web game (BluffHarbour.app/Web/) read-only over loopback HTTP at http://127.0.0.1:<port>/.
///
/// Why HTTP and not a WKURLSchemeHandler: the page's src/net.js lobbySupported() needs an http(s) origin for lobbies,
/// and http://127.0.0.1 is a secure context in WebKit (ES modules, WebRTC, clipboard). This plays the part of the
/// Android app's WebViewAssetLoader: bundled files only, and a missing file is a 404, never a network request.
///
/// Port policy: 48211, or 48212-48219 when it is taken. The port in use is remembered and preferred on the next
/// start, because the origin (and with it localStorage: settings, record, lobby rejoin secret) includes the port.
///
/// Threading: the listener's bookkeeping (`port`, `listener`, `onReady`) lives on the main queue; sockets and file
/// reads run on a private serial queue.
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

    /// Main queue: the listener is ready on this port (also after a restart).
    var onReady: ((UInt16) -> Void)?
    /// Main queue: the port of the ready listener, nil while (re)starting.
    private(set) var port: UInt16?

    private let root: URL
    private let rootPrefix: String
    private let queue = DispatchQueue(label: "io.github.veigapunk.bluffharbour.http")

    // Main queue only.
    private var listener: NWListener?
    private var order: [UInt16] = []
    private var orderIndex = 0
    private var tries = 0
    private var generation = 0
    private var probeConnection: NWConnection?

    /// Server queue only: open connections, held until they are cancelled.
    private var connections: [ObjectIdentifier: NWConnection] = [:]

    init(root: URL) {
        self.root = root.standardizedFileURL.resolvingSymlinksInPath()
        rootPrefix = self.root.path + "/"
    }

    // MARK: - Listener

    /// (Re)starts listening, trying the remembered port first.
    func start() {
        let saved = UInt16(clamping: UserDefaults.standard.integer(forKey: Self.portKey))
        let preferred = Self.ports.contains(saved) ? saved : Self.ports.lowerBound
        order = [preferred] + Self.ports.filter { $0 != preferred }
        orderIndex = 0
        tries = 0
        generation += 1
        listen()
    }

    /// After returning to the foreground: iOS may have reclaimed a suspended app's listening socket, so restart unless
    /// the listener is ready and actually accepts a connection.
    func ensureRunning() {
        guard let listener = listener else { start(); return }
        switch listener.state {
        case .setup:
            break // still starting; its state handler takes over
        case .ready:
            if let port = port { probe(port) } else { start() }
        default:
            start()
        }
    }

    private func listen() {
        listener?.cancel()
        listener = nil
        port = nil
        let candidate = order[orderIndex]
        let params = NWParameters(tls: nil, tcp: NWProtocolTCP.Options())
        params.requiredInterfaceType = .loopback
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: candidate)!)
        params.acceptLocalOnly = true
        // Rebinding the same port right after our own previous listener closed (TIME_WAIT) must not fail.
        params.allowLocalEndpointReuse = true
        let next: NWListener
        do {
            next = try NWListener(using: params)
        } catch {
            bindFailed()
            return
        }
        listener = next
        next.newConnectionHandler = { [weak self] connection in
            self?.accept(connection)
        }
        next.stateUpdateHandler = { [weak self, weak next] state in
            DispatchQueue.main.async {
                guard let self = self, let next = next, self.listener === next else { return }
                self.listenerChanged(state, port: candidate)
            }
        }
        next.start(queue: queue)
    }

    private func listenerChanged(_ state: NWListener.State, port candidate: UInt16) {
        switch state {
        case .ready:
            port = candidate
            tries = 0
            UserDefaults.standard.set(Int(candidate), forKey: Self.portKey)
            onReady?(candidate)
        case .waiting, .failed:
            let wasServing = port != nil
            listener?.cancel()
            listener = nil
            port = nil
            // Torn down after serving (for example while suspended): the same port again, so the page keeps its origin.
            if wasServing { start() } else { bindFailed() }
        default:
            break
        }
    }

    /// Up to three tries per port (our own previous socket may still be closing), then the next port; after a full
    /// round, a pause and the remembered port again.
    private func bindFailed() {
        tries += 1
        var delay = 0.3
        if tries >= 3 {
            tries = 0
            orderIndex += 1
            if orderIndex == order.count {
                orderIndex = 0
                delay = 2
            }
        }
        let scheduled = generation
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, self.generation == scheduled, self.listener == nil else { return }
            self.listen()
        }
    }

    /// Connects to our own port; a listener that does not answer within 1.5 s is restarted.
    private func probe(_ port: UInt16) {
        guard probeConnection == nil else { return }
        let connection = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!, using: .tcp)
        probeConnection = connection
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            let ok: Bool
            switch state {
            case .ready: ok = true
            case .waiting, .failed: ok = false
            default: return
            }
            DispatchQueue.main.async {
                guard let connection = connection else { return }
                self?.probeSettled(connection, ok: ok)
            }
        }
        connection.start(queue: queue)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self, weak connection] in
            guard let connection = connection else { return }
            self?.probeSettled(connection, ok: false)
        }
    }

    private func probeSettled(_ connection: NWConnection, ok: Bool) {
        guard probeConnection === connection else { return }
        probeConnection = nil
        connection.cancel()
        if !ok { start() }
    }

    // MARK: - Connections (server queue)

    private func accept(_ connection: NWConnection) {
        let id = ObjectIdentifier(connection)
        connections[id] = connection
        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .waiting, .failed:
                connection.cancel()
            case .cancelled:
                connection.stateUpdateHandler = nil
                self?.connections[id] = nil
            default:
                break
            }
        }
        connection.start(queue: queue)
        // WebKit opens speculative connections it may never use; none outlives 30 s.
        queue.asyncAfter(deadline: .now() + 30) { connection.cancel() }
        receive(connection, buffer: Data())
    }

    /// Reads until the end of the request head ("\r\n\r\n"), however the bytes are split; a request body is never read.
    private func receive(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, isComplete, error in
            guard let self = self else { connection.cancel(); return }
            var buffer = buffer
            if let data = data { buffer.append(data) }
            if let end = buffer.range(of: LocalServer.headerEnd) {
                let head = String(decoding: buffer[buffer.startIndex..<end.lowerBound], as: UTF8.self)
                self.send(self.reply(to: head), on: connection)
            } else if buffer.count > LocalServer.maxHeaderBytes {
                self.send(LocalServer.plain(431), on: connection)
            } else if isComplete || error != nil {
                connection.cancel()
            } else {
                self.receive(connection, buffer: buffer)
            }
        }
    }

    private func send(_ reply: Data, on connection: NWConnection) {
        connection.send(content: reply, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    // MARK: - HTTP

    private func reply(to head: String) -> Data {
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
        return out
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

    private static func plain(_ status: Int, extra: String = "", withBody: Bool = true) -> Data {
        let body = Data("\(status) \(reasons[status] ?? "")\n".utf8)
        var out = head(status, type: "text/plain; charset=utf-8", length: body.count, extra: extra)
        if withBody { out.append(body) }
        return out
    }
}
