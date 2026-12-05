import Foundation

/// Reads a room code from an invite link: bluffharbour://join?room=CODE or the public site with ?room=CODE.
/// A port of the Android app's Invite.java.
enum Invite {
    enum Link: Equatable {
        /// Not an invite: the public site without ?room=.
        case none
        /// An invite whose room code is missing or malformed.
        case malformed
        /// A valid room code, normalised.
        case room(String)
    }

    /// The public web build invite links are built on (Android BuildConfig.PUBLIC_URL), ending in "/".
    static let publicURL = "https://veigapunk.github.io/bluff-harbour-online/"

    /// The format src/net.js newRoomCode() produces: six characters, no 0/O or 1/I/L.
    private static let alphabet = Set("ABCDEFGHJKMNPQRSTUVWXYZ23456789")
    private static let siteHost = URL(string: publicURL)?.host ?? ""
    private static let sitePath: String = {
        var path = URL(string: publicURL)?.path ?? ""
        while path.hasSuffix("/") { path.removeLast() }
        return path
    }()

    static func parse(_ url: URL) -> Link {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return .malformed }
        let scheme = parts.scheme?.lowercased()
        let host = parts.host?.lowercased()
        let room = parts.queryItems?.first(where: { $0.name == "room" })?.value
        if scheme == "bluffharbour" && host == "join" { return normalize(room) }
        if scheme == "https" && host == siteHost.lowercased() && onSite(parts.path) {
            return room == nil ? .none : normalize(room)
        }
        return .malformed
    }

    /// A code typed or linked anywhere: trimmed, upper-cased, and only when it matches the room format.
    static func normalize(_ room: String?) -> Link {
        guard let room = room else { return .malformed }
        let code = room.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        return code.count == 6 && code.allSatisfy({ alphabet.contains($0) }) ? .room(code) : .malformed
    }

    private static func onSite(_ path: String) -> Bool {
        path == sitePath || path.hasPrefix(sitePath + "/")
    }
}
