import Foundation

// Host for tools/check-server.sh: serves the directory in argv[1] as the app serves Web/, prints "READY <port>".
setvbuf(stdout, nil, _IOLBF, 0)
let server = LocalServer(root: URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true))
server.onReady = { port in print("READY \(port)") }
server.start()
dispatchMain()
