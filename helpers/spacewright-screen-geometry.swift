// Read-only: no NSApplication, activation, windows or Apple Events.
import AppKit
import CoreGraphics
import Foundation

func finiteNumber(_ value: Any?) -> NSNumber? {
    guard let number = value as? NSNumber, number.doubleValue.isFinite else { return nil }
    return number
}

func finiteDisplayFrame(x: CGFloat, y: CGFloat, w: CGFloat, h: CGFloat) -> [String: CGFloat]? {
    guard x.isFinite, y.isFinite, w.isFinite, h.isFinite else { return nil }
    return ["x": x, "y": y, "w": w, "h": h]
}

func usableDisplayFrame(bounds: CGRect, screen: CGRect, visible: CGRect, menuInset: CGFloat) -> [String: CGFloat]? {
    let appKitTop = screen.maxY - visible.maxY
    let top = max(appKitTop, menuInset)
    return finiteDisplayFrame(
        x: bounds.minX + visible.minX - screen.minX,
        y: bounds.minY + top,
        w: visible.width,
        h: visible.height - (top - appKitTop)
    )
}

func finiteWindowFrame(_ bounds: [String: Any]) -> [String: NSNumber]? {
    guard let x = finiteNumber(bounds["X"]),
          let y = finiteNumber(bounds["Y"]),
          let w = finiteNumber(bounds["Width"]),
          let h = finiteNumber(bounds["Height"]) else { return nil }
    return ["x": x, "y": y, "w": w, "h": h]
}

// The compositor surface is a best-effort signal. Match a system process by
// bundle identifier and PID, independently of its localized name.
func missionControlSurface(owner: Int32, layer: Int, dock: Set<Int32>, windowManager: Set<Int32>) -> Bool {
    (layer == 18 && dock.contains(owner)) || (layer == 19 && windowManager.contains(owner))
}

#if SPACEWRIGHT_GEOMETRY_SELF_TEST
let validDisplay = finiteDisplayFrame(x: 0, y: 0, w: 1620, h: 2025)
let invalidDisplay = finiteDisplayFrame(x: .infinity, y: 0, w: 1620, h: 2025)
let validWindow = finiteWindowFrame([
    "X": NSNumber(value: 10), "Y": NSNumber(value: 20),
    "Width": NSNumber(value: 800), "Height": NSNumber(value: 600),
])
let invalidWindow = finiteWindowFrame([
    "X": NSNumber(value: Double.infinity), "Y": NSNumber(value: Double.nan),
    "Width": NSNumber(value: 800), "Height": NSNumber(value: 600),
])
let secondary = CGRect(x: 1920, y: 0, width: 1314, height: 985)
let belowMenu = CGRect(x: 1920, y: 0, width: 1314, height: 954)
let dockOnly = CGRect(x: 1920, y: 50, width: 1314, height: 935)
let expected: [String: CGFloat] = ["x": 1920, "y": 31, "w": 1314, "h": 954]
guard validDisplay != nil, invalidDisplay == nil,
      validWindow != nil, invalidWindow == nil,
      usableDisplayFrame(bounds: secondary, screen: secondary, visible: secondary, menuInset: 31) == expected,
      usableDisplayFrame(bounds: secondary, screen: secondary, visible: belowMenu, menuInset: 31) == expected,
      usableDisplayFrame(bounds: secondary, screen: secondary, visible: dockOnly, menuInset: 31)?["h"] == 904,
      usableDisplayFrame(bounds: secondary, screen: secondary, visible: secondary, menuInset: 0)?["y"] == 0,
      missionControlSurface(owner: 10, layer: 18, dock: [10], windowManager: [20]),
      missionControlSurface(owner: 20, layer: 19, dock: [10], windowManager: [20]),
      !missionControlSurface(owner: 30, layer: 19, dock: [10], windowManager: [20]),
      !missionControlSurface(owner: 10, layer: 27, dock: [10], windowManager: [20]) else {
    FileHandle.standardError.write(Data("screen geometry self-test failed\n".utf8))
    exit(1)
}
print("OK      screen geometry rejects non-finite frames")
#else
// yabai reserves the configured menu bar on each display. AppKit can omit it
// from visibleFrame on an unfocused display, including Sidecar.
func menuBarInsets() -> ((UInt32, CFUUID) -> CGFloat)? {
    guard let skylight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY),
          let connectionSymbol = dlsym(skylight, "SLSMainConnectionID"),
          let autohideSymbol = dlsym(skylight, "SLSGetMenuBarAutohideEnabled") else { return nil }
    let connection = unsafeBitCast(connectionSymbol, to: (@convention(c) () -> Int32).self)()
    let getAutohide = unsafeBitCast(autohideSymbol, to: (@convention(c) (Int32, UnsafeMutablePointer<Int32>) -> Int32).self)
    var autohide: Int32 = 0
    guard getAutohide(connection, &autohide) == 0, autohide == 0 else { return nil }

    #if arch(arm64)
    guard let heightSymbol = dlsym(skylight, "SLSGetDisplayMenubarHeight") else { return nil }
    let getHeight = unsafeBitCast(heightSymbol, to: (@convention(c) (UInt32, UnsafeMutablePointer<UInt32>) -> Int32).self)
    return { id, _ in
        var height: UInt32 = 0
        return getHeight(id, &height) == 0 ? CGFloat(height) + 1 : 0
    }
    #elseif arch(x86_64)
    guard let spaceSymbol = dlsym(skylight, "SLSManagedDisplayGetCurrentSpace"),
          let boundsSymbol = dlsym(skylight, "SLSGetRevealedMenuBarBounds") else { return nil }
    let getSpace = unsafeBitCast(spaceSymbol, to: (@convention(c) (Int32, CFString) -> UInt64).self)
    let getBounds = unsafeBitCast(boundsSymbol, to: (@convention(c) (UnsafeMutablePointer<CGRect>, Int32, UInt64) -> Int32).self)
    return { _, uuid in
        guard let identifier = CFUUIDCreateString(nil, uuid) else { return 0 }
        let space = getSpace(connection, identifier)
        var bounds = CGRect.zero
        return space != 0 && getBounds(&bounds, connection, space) == 0 ? bounds.height + 1 : 0
    }
    #else
    return nil
    #endif
}

// A window on an inactive Space can still be ordered in. Only a successful
// native query can distinguish an ordered-out surface from such a window.
func windowOrderQuery() -> ((UInt32) -> Bool?)? {
    guard let skylight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY),
          let connectionSymbol = dlsym(skylight, "SLSMainConnectionID"),
          let orderSymbol = dlsym(skylight, "SLSWindowIsOrderedIn") else { return nil }
    let connection = unsafeBitCast(connectionSymbol, to: (@convention(c) () -> Int32).self)()
    let query = unsafeBitCast(orderSymbol, to: (@convention(c) (Int32, UInt32, UnsafeMutablePointer<UInt8>) -> Int32).self)
    return { id in
        var ordered: UInt8 = 255
        guard query(connection, id, &ordered) == 0, ordered <= 1 else { return nil }
        return ordered == 1
    }
}

// Read the WindowServer roster independently of the yabai daemon.
func nativeSpaces(displayUUIDs: [String], mainUUID: String) -> [[String: Any]]? {
    guard let skylight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY),
          let connectionSymbol = dlsym(skylight, "SLSMainConnectionID"),
          let spacesSymbol = dlsym(skylight, "SLSCopyManagedDisplaySpaces") else { return nil }
    defer { dlclose(skylight) }
    let connection = unsafeBitCast(connectionSymbol, to: (@convention(c) () -> Int32).self)()
    let copySpaces = unsafeBitCast(spacesSymbol, to: (@convention(c) (Int32) -> Unmanaged<CFArray>?).self)
    guard let displays = copySpaces(connection)?.takeRetainedValue() as? [[String: Any]] else { return nil }
    var seenDisplays = Set<String>()
    var seenSpaces = Set<String>()
    var roster = [[String: Any]]()
    for display in displays {
        guard let identifier = display["Display Identifier"] as? String,
              let spaces = display["Spaces"] as? [[String: Any]], !spaces.isEmpty else { return nil }
        let uuid = (identifier == "Main" ? mainUUID : identifier).uppercased()
        guard seenDisplays.insert(uuid).inserted else { return nil }
        for space in spaces {
            guard let spaceUUID = (space["uuid"] as? String)?.uppercased(), !spaceUUID.isEmpty,
                  seenSpaces.insert(spaceUUID).inserted, let type = space["type"] as? Int else { return nil }
            var entry: [String: Any] = ["uuid": spaceUUID, "displayUuid": uuid, "type": type]
            // Keep the UUID roster usable for label recovery even when a move
            // cannot be authorised. Never substitute the Mission Control index.
            if let managed = space["ManagedSpaceID"] as? Int, managed > 0,
               space["id64"] == nil || (space["id64"] as? Int) == managed {
                entry["managedId"] = managed
            }
            roster.append(entry)
        }
    }
    guard seenDisplays == Set(displayUUIDs.map { $0.uppercased() }) else { return nil }
    return roster
}

func desktopStatus(includeSpaces: Bool = false) -> [String: Any] {
    func result(_ status: String, _ uuids: [String] = [], _ layout: [String] = []) -> [String: Any] {
        ["status": status, "displayUuids": uuids.sorted(), "displayLayout": layout.sorted()]
    }
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
          session[kCGSessionOnConsoleKey as String] as? Bool == true,
          session[kCGSessionLoginDoneKey as String] as? Bool == true else {
        return result("session_unavailable")
    }
    if session["CGSSessionScreenIsLocked"] as? Bool == true {
        return result("session_locked")
    }
    var active = [CGDirectDisplayID](repeating: 0, count: 32)
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(UInt32(active.count), &active, &count) == .success,
          count > 0, count < active.count else { return result("display_unavailable") }
    let ids = Array(active.prefix(Int(count)))
    let uuids = ids.compactMap { id in
        CGDisplayCreateUUIDFromDisplayID(id).map { CFUUIDCreateString(nil, $0.takeRetainedValue()) as String }
    }
    let screenIds = NSScreen.screens.compactMap {
        ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
    }
    guard uuids.count == ids.count, Set(ids) == Set(screenIds),
          ids.allSatisfy({ CGDisplayIsAsleep($0) == 0 }) else {
        return result("display_settling", uuids)
    }
    guard let rows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]],
          !rows.isEmpty else { return result("desktop_state_unknown", uuids) }
    let dock = Set(NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").map(\.processIdentifier))
    let manager = Set(NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.WindowManager").map(\.processIdentifier))
    if rows.contains(where: { row in
        guard let owner = row[kCGWindowOwnerPID as String] as? NSNumber,
              let layer = row[kCGWindowLayer as String] as? NSNumber else { return false }
        return missionControlSurface(owner: owner.int32Value, layer: layer.intValue, dock: dock, windowManager: manager)
    }) { return result("mission_control_active", uuids) }
    let version = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
    guard version <= 27, version >= 12, version >= 27 ? !manager.isEmpty : !dock.isEmpty else {
        return result("desktop_state_unknown", uuids)
    }
    let layout = zip(ids, uuids).map { id, uuid in
        let frame = CGDisplayBounds(id)
        return "\(uuid):\(frame.origin.x):\(frame.origin.y):\(frame.width):\(frame.height):\(CGDisplayRotation(id))"
    }
    var ready = result("ready", uuids, layout)
    ready["builtInUuids"] = zip(ids, uuids).compactMap { id, uuid in
        CGDisplayIsBuiltin(id) != 0 ? uuid : nil
    }
    if includeSpaces, let main = ids.firstIndex(of: CGMainDisplayID()), let spaces = nativeSpaces(displayUUIDs: uuids, mainUUID: uuids[main]) {
        ready["spaces"] = spaces
    }
    return ready
}

if CommandLine.arguments.contains("--desktop-state") {
    let data = try JSONSerialization.data(withJSONObject: desktopStatus(includeSpaces: CommandLine.arguments.contains("--space-roster")))
    FileHandle.standardOutput.write(data)
    exit(0)
}

let menuBarInset = menuBarInsets()
let screens: [[String: Any]] = NSScreen.screens.compactMap { screen -> [String: Any]? in
    guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber,
          let uuid = CGDisplayCreateUUIDFromDisplayID(id.uint32Value) else { return nil }
    let bounds = CGDisplayBounds(id.uint32Value)
    let identifier = uuid.takeRetainedValue()
    let inset = menuBarInset?(id.uint32Value, identifier) ?? 0
    guard let frame = usableDisplayFrame(
        bounds: bounds, screen: screen.frame, visible: screen.visibleFrame,
        menuInset: inset > 0 && inset < bounds.height ? inset : 0
    ) else { return nil }
    return ["uuid": CFUUIDCreateString(nil, identifier) as String,
            "frame": frame]
}
do {
    // WindowServer bounds are authoritative even when yabai's AX event cache
    // has not caught up with a display rotation or a background window change.
    // Resolve bundle metadata once per running application, without reading titles.
    var bundles: [pid_t: String] = [:]
    for app in NSWorkspace.shared.runningApplications {
        if let bundle = app.bundleIdentifier { bundles[app.processIdentifier] = bundle }
    }
    let rows = CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [[String: Any]] ?? []
    let orderedIn = windowOrderQuery()
    let windows: [[String: Any]] = rows.compactMap { row -> [String: Any]? in
        guard let id = row[kCGWindowNumber as String] as? NSNumber,
              let pid = row[kCGWindowOwnerPID as String] as? NSNumber,
              let bounds = row[kCGWindowBounds as String] as? [String: Any],
              let frame = finiteWindowFrame(bounds) else { return nil }
        var entry: [String: Any] = ["id": id, "pid": pid, "frame": frame]
        if let bundle = bundles[pid.int32Value] { entry["nativeBundleId"] = bundle }
        if (row[kCGWindowIsOnscreen as String] as? Bool) == true,
           (row[kCGWindowLayer as String] as? Int) == 0 { entry["onScreen"] = true }
        if orderedIn?(id.uint32Value) == false { entry["orderedOut"] = true }
        return entry
    }
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: ["displays": screens, "windows": windows, "desktop": desktopStatus()]))
} catch {
    FileHandle.standardError.write(Data("screen geometry unavailable: \(error)\n".utf8))
    exit(1)
}
#endif
