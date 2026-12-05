import Foundation
#if canImport(os)
import os
#endif

/// The shell's log: os.Logger on Apple platforms (collect with
/// `log show --predicate 'subsystem == "io.github.veigapunk.bluffharbour"'`), stderr elsewhere so LocalServer can be
/// run and checked on Linux. Messages hold no secrets (URLs, ports, errno), so they are logged public.
///
/// `notice` is for what is worth keeping: state changes, failures, refusals. `debug` is for per-request and per-event
/// traces; the system keeps those in memory only (`log stream --level debug` shows them), and on Linux they are
/// printed only when BH_LOG_DEBUG is set.
enum Log {
    #if canImport(os)
    private static let logger = Logger(subsystem: "io.github.veigapunk.bluffharbour", category: "shell")
    #else
    private static let debugEnabled = ProcessInfo.processInfo.environment["BH_LOG_DEBUG"] != nil
    #endif

    static func notice(_ message: String) {
        #if canImport(os)
        logger.notice("\(message, privacy: .public)")
        #else
        FileHandle.standardError.write(Data(("[shell] " + message + "\n").utf8))
        #endif
    }

    /// `message` is built only when the entry is kept.
    static func debug(_ message: @autoclosure () -> String) {
        #if canImport(os)
        let text = message()
        logger.debug("\(text, privacy: .public)")
        #else
        if debugEnabled { FileHandle.standardError.write(Data(("[shell] " + message() + "\n").utf8)) }
        #endif
    }
}
