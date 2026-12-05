// Screen text for yogurt-mac (screen-watch, screen-ocr, screen-auth; see the list at the top of main.swift).
// Its own file on purpose: Vision and ScreenCaptureKit are imported only here. Imported in main.swift they made Swift's
// type checker give up on long expressions elsewhere in that file (the calendar colour, the calendar sort).
import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit
import Vision

// MARK: screen text: what is on the screen while a meeting records (screen-watch), read as text, never kept as pictures

/// An image file as a picture, or nil (screen-ocr and screen-diff read files, so they need no screen permission)
func loadImage(_ path: String) -> CGImage? {
  guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return nil }
  return CGImageSourceCreateImageAtIndex(source, 0, nil)
}

/// One JSON line in a single write, so a reader waiting for a line never waits on a buffered newline
func emitLine(_ v: [String: Any]) {
  guard var data = try? JSONSerialization.data(withJSONObject: v, options: [.sortedKeys]) else { return }
  data.append(0x0A)
  FileHandle.standardOutput.write(data)
}

/// The text in an image, top to bottom: lines Vision is at least 30 % sure of, joined by newlines (at most 20,000 characters)
func recognizeText(_ image: CGImage, fast: Bool) -> (text: String, lines: Int) {
  autoreleasepool {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = fast ? .fast : .accurate
    // names, numbers and product words are what a meeting shows: "correcting" them to dictionary words does harm
    request.usesLanguageCorrection = false
    do { try VNImageRequestHandler(cgImage: image, options: [:]).perform([request]) } catch { return ("", 0) }
    // Vision's boxes are 0...1 with the origin at the bottom left: higher midY is higher on the screen
    let ordered = (request.results ?? []).sorted { a, b in
      abs(a.boundingBox.midY - b.boundingBox.midY) > 0.01 ? a.boundingBox.midY > b.boundingBox.midY : a.boundingBox.minX < b.boundingBox.minX
    }
    let lines = ordered.compactMap { o -> String? in
      guard let best = o.topCandidates(1).first, best.confidence >= 0.3 else { return nil }
      let s = best.string.trimmingCharacters(in: .whitespacesAndNewlines)
      return s.isEmpty ? nil : s
    }
    return (String(lines.joined(separator: "\n").prefix(20_000)), lines.count)
  }
}

let thumbWidth = 160, thumbHeight = 90

/// A small grey copy of the picture: "did anything change" is answered on this, so the costly reading of the text only
/// happens when it did
func thumbnail(_ image: CGImage) -> [UInt8] {
  var pixels = [UInt8](repeating: 0, count: thumbWidth * thumbHeight)
  pixels.withUnsafeMutableBytes { buffer in
    guard let ctx = CGContext(data: buffer.baseAddress, width: thumbWidth, height: thumbHeight, bitsPerComponent: 8, bytesPerRow: thumbWidth,
                              space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return }
    ctx.interpolationQuality = .medium
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: thumbWidth, height: thumbHeight))
  }
  return pixels
}

/// The share of the small picture's points that got visibly lighter or darker (more than 16 of 255). A cursor, a blinking
/// caret or a clock moves a few points; a new slide or a new line of chat moves more than half a percent.
func changedShare(_ a: [UInt8], _ b: [UInt8]) -> Double {
  guard a.count == b.count, !a.isEmpty else { return 1 }
  var changed = 0
  for i in 0..<a.count where abs(Int(a[i]) - Int(b[i])) > 16 { changed += 1 }
  return Double(changed) / Double(a.count)
}
/// At least this share changed since the last picture that was read: read the text again. Measured with screen-diff on a
/// 2880 x 1800 page of interface-size text: a clock tick or a one-word "ok" moves 0.01 %, "Thanks!" 0.04 %, a short chat
/// line 0.09 %, a normal message 0.2 %, a long one 0.4 %, a new slide 3 %. The comparison is with the last picture read, not
/// the last one seen, so changes too small one at a time add up until they cross it. A call window with live video tiles
/// is over it at every look: then the text is read every MS ms, never more often.
let changeThreshold = 0.0005

/// The display the front window is on (the call, a shared document), else the first one
func frontDisplay(_ displays: [SCDisplay]) -> SCDisplay? {
  if let front = NSWorkspace.shared.frontmostApplication,
     let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
    // front to back: the first normal window of the front app
    for w in windows where (w[kCGWindowOwnerPID as String] as? Int32) == front.processIdentifier && (w[kCGWindowLayer as String] as? Int) == 0 {
      if let b = w[kCGWindowBounds as String] as? [String: CGFloat] {
        let mid = CGPoint(x: (b["X"] ?? 0) + (b["Width"] ?? 0) / 2, y: (b["Y"] ?? 0) + (b["Height"] ?? 0) / 2)
        if let d = displays.first(where: { $0.frame.contains(mid) }) { return d }
      }
    }
  }
  return displays.first
}

/// One snapshot of the whole display the front window is on, with the excluded apps' windows left out of it. Only for the
/// person's own choice of whole-display reading (--display): by default nothing but the call's window is read. A single
/// capture, not a running stream: nothing keeps capturing between looks.
func snapshot(excluding: Set<String>) async throws -> (image: CGImage, display: CGDirectDisplayID) {
  let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
  guard let display = frontDisplay(content.displays) else { throw NSError(domain: "yogurt", code: 1, userInfo: [NSLocalizedDescriptionKey: "no display"]) }
  let skipped = content.applications.filter { excluding.contains($0.bundleIdentifier) }
  let filter = SCContentFilter(display: display, excludingApplications: skipped, exceptingWindows: [])
  let config = SCStreamConfiguration()
  // twice the points (a Retina display's own pixels), at most 2880 wide: small interface text needs the pixels, more costs for nothing
  let scale = min(2.0, 2880.0 / Double(max(1, display.width)))
  config.width = Int(Double(display.width) * scale)
  config.height = Int(Double(display.height) * scale)
  config.showsCursor = false
  let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
  return (image, display.displayID)
}

// MARK: what is read: the call's own window by default; other apps only by name; the whole display only when asked for

/// A window as the choice of what to read sees it: a ScreenCaptureKit window, or a made-up one (screen-select, for tests)
struct WinInfo {
  let id: UInt32
  let bundleId: String
  let app: String
  let frame: CGRect
  let layer: Int
  let onScreen: Bool
}

/// Which windows to read, out of the windows on screen. Nothing else is ever read:
///  - "call": a window accessibility found to be the live call (its id is in callIds), still on screen
///  - "also": a normal window of an app the person named, big enough to hold something worth reading
/// An excluded app's windows (a password manager) are never read, whichever list names them. A window is picked once.
func pickWindows(_ windows: [WinInfo], callIds: Set<UInt32>, also: Set<String>, excluded: Set<String>) -> [(win: WinInfo, kind: String)] {
  var picked: [(win: WinInfo, kind: String)] = []
  var seen = Set<UInt32>()
  for w in windows where w.onScreen && !excluded.contains(w.bundleId) && !seen.contains(w.id) {
    if callIds.contains(w.id), w.frame.width >= 100, w.frame.height >= 100 {
      picked.append((w, "call")); seen.insert(w.id)
    } else if also.contains(w.bundleId), w.layer == 0, w.frame.width >= 200, w.frame.height >= 150 {
      picked.append((w, "also")); seen.insert(w.id)
    }
  }
  return picked
}

/// The windows of these apps that are the live call, by the same reading Yogurt uses to name who is talking: Zoom's meeting
/// window, a Teams window with a Leave or Mute button, Webex's meeting surfaces, a browser window whose front tab is a Meet call.
/// Another window of the same app (a Teams chat, a browser tab with email) is not one. Needs Accessibility.
func callWindowIds(_ bundleIds: [String]) -> Set<UInt32> {
  var found = Set<UInt32>()
  for id in bundleIds {
    for r in NSRunningApplication.runningApplications(withBundleIdentifier: id) {
      let app = AXUIElementCreateApplication(r.processIdentifier)
      AXUIElementSetMessagingTimeout(app, 0.5)
      askTree(app, r)
      for w in callWindows(app, id).wins { if let n = windowNumber(w) { found.insert(n) } }
    }
  }
  return found
}

/// One snapshot of one window: that window's own picture, whatever is above or beside it on the screen
func windowSnapshot(_ w: SCWindow) async throws -> CGImage {
  let filter = SCContentFilter(desktopIndependentWindow: w)
  let config = SCStreamConfiguration()
  // the window's own pixels (a Retina display's two per point), at most 2880 wide
  let factor = min(Double(SCShareableContent.info(for: filter).pointPixelScale), 2880.0 / Double(max(1, w.frame.width)))
  config.width = max(1, Int(Double(w.frame.width) * factor))
  config.height = max(1, Int(Double(w.frame.height) * factor))
  config.showsCursor = false
  return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
}

/// What is read, and from which apps. display is the person's own choice and says so in every reading.
struct ScreenScope {
  var callApps: [String]
  var also: Set<String>
  var display: Bool
  var excluded: Set<String>
}

/// One thing looked at: a call window, a window of a named app, or (only when asked for) the whole display
struct Look {
  let key: String
  let kind: String
  let app: String
  let bundleId: String
  let image: CGImage
}

/// The label of a whole-display reading: it does not name one app, because the words may come from any of them
let wholeDisplayLabel = "Whole display (any app)"

/// Looks at what the scope allows, now. Trouble with one window is told in `problems` and the others are still read.
func looks(_ scope: ScreenScope, problems: inout [String]) async throws -> [Look] {
  if scope.display {
    let frontId = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
    if scope.excluded.contains(frontId) { return [] }
    let (image, _) = try await snapshot(excluding: scope.excluded)
    return [Look(key: "display", kind: "display", app: wholeDisplayLabel, bundleId: "", image: image)]
  }
  let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
  var callIds = Set<UInt32>()
  if !scope.callApps.isEmpty {
    if AXIsProcessTrusted() { callIds = callWindowIds(scope.callApps) } else { problems.append("no-accessibility") }
  }
  let infos = content.windows.map {
    WinInfo(id: $0.windowID, bundleId: $0.owningApplication?.bundleIdentifier ?? "", app: $0.owningApplication?.applicationName ?? "",
            frame: $0.frame, layer: $0.windowLayer, onScreen: $0.isOnScreen)
  }
  var found: [Look] = []
  for pick in pickWindows(infos, callIds: callIds, also: scope.also, excluded: scope.excluded) {
    guard let w = content.windows.first(where: { $0.windowID == pick.win.id }) else { continue }
    do {
      found.append(Look(key: "w\(pick.win.id)", kind: pick.kind, app: pick.win.app, bundleId: pick.win.bundleId, image: try await windowSnapshot(w)))
    } catch { problems.append(error.localizedDescription) }
  }
  return found
}

/// Leaves the way the call watch does: the browsers and Teams asked for their page are told to stop
func quit() -> Never { resetTrees(); exit(0) }

func watchScreen(every ms: Int, scope: ScreenScope, fast: Bool, once: Bool) -> Never {
  guard CGPreflightScreenCaptureAccess() else {
    emitLine(["t": Int(Date().timeIntervalSince1970 * 1000), "error": "no-permission"])
    exit(once ? 1 : 0)
  }
  if !scope.display && scope.callApps.isEmpty && scope.also.isEmpty {
    emitLine(["t": Int(Date().timeIntervalSince1970 * 1000), "error": "nothing-to-read"])
    exit(once ? 1 : 0)
  }
  // A command-line tool has no connection to the window server until it asks for one. ScreenCaptureKit's window filter asserts
  // (and ends the process) without it, so it is made here, before anything is captured.
  _ = NSApplication.shared
  _ = CGMainDisplayID()
  let parent = getppid()
  // Yogurt closing our stdin (or quitting) ends the watch
  if !once { FileHandle.standardInput.readabilityHandler = { h in if h.availableData.isEmpty { quit() } } }
  Task(priority: .utility) {
    // what each thing looked at showed last time it was read: its small grey copy and its text
    var last: [String: (thumb: [UInt8], text: String)] = [:]
    var reported = Set<String>()
    var wasEmpty = false
    func tell(_ why: String) {
      if reported.insert(why).inserted { emitLine(["t": Int(Date().timeIntervalSince1970 * 1000), "error": why]) }
    }
    while true {
      if getppid() != parent { quit() }
      let started = Date()
      var problems: [String] = []
      do {
        let seen = try await looks(scope, problems: &problems)
        // a window that went away is forgotten, so it is read whole when it comes back
        last = last.filter { entry in seen.contains { $0.key == entry.key } }
        for look in seen {
          let thumb = thumbnail(look.image)
          let share = last[look.key].map { changedShare($0.thumb, thumb) } ?? 1
          guard once || share >= changeThreshold else { continue }
          let read = recognizeText(look.image, fast: fast)
          let before = last[look.key]?.text
          last[look.key] = (thumb, read.text)
          if once || read.text != (before ?? "") {
            emitLine(["t": Int(Date().timeIntervalSince1970 * 1000), "scope": look.kind, "app": look.app, "bundleId": look.bundleId,
                      "text": read.text, "lines": read.lines, "changed": (share * 1000).rounded() / 1000])
          }
        }
        // nothing to read (no call window up yet): said once, then quiet until there is
        if seen.isEmpty && !scope.display && !wasEmpty { tell("no-call-window") }
        wasEmpty = seen.isEmpty
      } catch {
        // each kind of trouble is told once; the next look may well work
        tell(error.localizedDescription)
        if once { exit(1) }
      }
      for p in problems { tell(p) }
      if once { exit(0) }
      let wait = max(0.2, Double(ms) / 1000 - Date().timeIntervalSince(started))
      try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
    }
  }
  dispatchMain()
}

/// The apps running now that have a window of their own (the ones in the Dock): what the person can pick to read besides the call
/// window. Name and bundle id only; nothing about what is in them.
func runningAppsList() -> [[String: String]] {
  NSWorkspace.shared.runningApplications
    .filter { $0.activationPolicy == .regular && $0.bundleIdentifier != nil }
    .map { ["id": $0.bundleIdentifier!, "name": $0.localizedName ?? $0.bundleIdentifier!] }
    .sorted { $0["name"]!.localizedCaseInsensitiveCompare($1["name"]!) == .orderedAscending }
}

/// screen-select: the choice of windows, on windows given as JSON on stdin (for tests: no screen and no permission needed)
///   {"windows":[{"id","bundleId","app","x","y","w","h","layer","onScreen"}], "callWindowIds":[…], "also":[bundle ids], "exclude":[bundle ids]}
/// → [{"id","kind"}]
func runScreenSelect() -> Never {
  let data = FileHandle.standardInput.readDataToEndOfFile()
  guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let raw = json["windows"] as? [[String: Any]] else {
    fail("screen-select reads JSON on stdin: {\"windows\":[…], \"callWindowIds\":[…], \"also\":[…], \"exclude\":[…]}")
  }
  func num(_ v: Any?) -> Double { (v as? NSNumber)?.doubleValue ?? 0 }
  let windows = raw.map {
    WinInfo(id: UInt32(num($0["id"])), bundleId: $0["bundleId"] as? String ?? "", app: $0["app"] as? String ?? "",
            frame: CGRect(x: num($0["x"]), y: num($0["y"]), width: num($0["w"]), height: num($0["h"])), layer: Int(num($0["layer"])), onScreen: $0["onScreen"] as? Bool ?? false)
  }
  let calls = Set((json["callWindowIds"] as? [NSNumber] ?? []).map { $0.uint32Value })
  let picked = pickWindows(windows, callIds: calls, also: Set(json["also"] as? [String] ?? []), excluded: Set(json["exclude"] as? [String] ?? []))
  out(picked.map { ["id": Int($0.win.id), "kind": $0.kind] })
  exit(0)
}
