import Foundation
#if canImport(os)
import os
#endif

/// The shell's log: os.Logger on Apple platforms (collect with
/// `log show --predicate 'subsystem == "io.github.veigapunk.bluffharbour"'`), stderr elsewhere so LocalServer can be
/// run and checked on Linux. Messages hold no secrets (URLs, ports, errno), so they are logged public.
enum Log {
    #if canImport(os)
    private static let logger = Logger(subsystem: "io.github.veigapunk.bluffharbour", category: "shell")
    #endif

    static func notice(_ message: String) {
        #if canImport(os)
        logger.notice("\(message, privacy: .public)")
        #else
        FileHandle.standardError.write(Data(("[shell] " + message + "\n").utf8))
        #endif
    }
}
