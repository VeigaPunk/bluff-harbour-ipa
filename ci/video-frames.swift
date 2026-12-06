// Extracts still frames from a simulator screen recording (`xcrun simctl io … recordVideo`), so a moment too short
// for `simctl io screenshot` (the launch screen and splash of a cold launch) still ends up as a PNG.
//
// Usage: swift ci/video-frames.swift VIDEO OUT_DIR [EVERY_SECONDS] [FIRST_SECONDS]
//   Writes OUT_DIR/<prefix>-<t>.png every EVERY_SECONDS (default 0.5) for the first FIRST_SECONDS (default 12) of
//   the video, longest side at most 1400 px; prefix is the video's file name without extension. macOS only.
import AVFoundation
import Foundation
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
guard args.count >= 3 else {
    FileHandle.standardError.write(Data("usage: swift ci/video-frames.swift VIDEO OUT_DIR [EVERY_SECONDS] [FIRST_SECONDS]\n".utf8))
    exit(2)
}
let video = URL(fileURLWithPath: args[1])
let outDir = URL(fileURLWithPath: args[2], isDirectory: true)
let every = args.count > 3 ? Double(args[3]) ?? 0.5 : 0.5
let first = args.count > 4 ? Double(args[4]) ?? 12 : 12
let prefix = video.deletingPathExtension().lastPathComponent
try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

let asset = AVURLAsset(url: video)
let duration = try await asset.load(.duration).seconds
let generator = AVAssetImageGenerator(asset: asset)
generator.appliesPreferredTrackTransform = true
generator.requestedTimeToleranceBefore = .zero
generator.requestedTimeToleranceAfter = .zero
generator.maximumSize = CGSize(width: 1400, height: 1400)

var written = 0
var t = 0.0
while t < min(duration, first) {
    let (image, actual) = try await generator.image(at: CMTime(seconds: t, preferredTimescale: 600))
    let name = String(format: "%@-%05.2f.png", prefix, actual.seconds)
    let url = outDir.appendingPathComponent(name)
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        throw NSError(domain: "video-frames", code: 1, userInfo: [NSLocalizedDescriptionKey: "cannot write \(url.path)"])
    }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else {
        throw NSError(domain: "video-frames", code: 2, userInfo: [NSLocalizedDescriptionKey: "cannot finalize \(url.path)"])
    }
    written += 1
    t += every
}
print("video-frames: \(written) frames from \(video.lastPathComponent) (\(String(format: "%.1f", duration)) s) into \(outDir.path)")
