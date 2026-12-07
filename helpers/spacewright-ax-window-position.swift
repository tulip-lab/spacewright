import ApplicationServices
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("native window position: \(message)\n".utf8))
    exit(1)
}

let arguments = CommandLine.arguments
guard arguments.count == 5,
      let pid = pid_t(arguments[1]), pid > 1,
      let windowID = CGWindowID(arguments[2]), windowID > 0,
      let x = Int32(arguments[3]), let y = Int32(arguments[4]) else {
    fail("expected a process ID, window ID, and absolute coordinates")
}
guard AXIsProcessTrusted() else { fail("Accessibility permission is unavailable") }
guard let rows = CGWindowListCopyWindowInfo(.optionIncludingWindow, windowID) as? [[String: Any]],
      rows.contains(where: {
          ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowID
              && ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
      }) else { fail("WindowServer no longer reports the requested window and owner") }

// Accessibility window order and titles are not identities. Resolve the
// exact WindowServer ID from a newly enumerated Accessibility reference.
guard let framework = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY),
      let symbol = dlsym(framework, "_AXUIElementGetWindow") else {
    fail("Accessibility window identity lookup is unavailable")
}
let identify = unsafeBitCast(symbol, to: (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self)
let application = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(application, 1)
var list: CFTypeRef?
guard AXUIElementCopyAttributeValue(application, kAXWindowsAttribute as CFString, &list) == .success,
      let windows = list as? [AXUIElement] else { fail("could not enumerate the application's Accessibility windows") }
let matches = windows.filter { window in
    var id: CGWindowID = 0
    return identify(window, &id) == .success && id == windowID
}
guard matches.count == 1, let window = matches.first else { fail("could not resolve one matching Accessibility window") }
AXUIElementSetMessagingTimeout(window, 1)
var writable = DarwinBoolean(false)
var role: CFTypeRef?
guard AXUIElementCopyAttributeValue(window, kAXRoleAttribute as CFString, &role) == .success,
      role as? String == kAXWindowRole,
      AXUIElementIsAttributeSettable(window, kAXPositionAttribute as CFString, &writable) == .success,
      writable.boolValue else { fail("the matched window has no writable Accessibility position") }
var point = CGPoint(x: Int(x), y: Int(y))
guard let value = AXValueCreate(.cgPoint, &point) else { fail("could not encode the requested position") }
let result = AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, value)
guard result == .success else { fail("position update failed (Accessibility error \(result.rawValue))") }
