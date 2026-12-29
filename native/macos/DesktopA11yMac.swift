import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

struct HelperError: Error {
  let code: String
  let message: String
  let hint: String?
  let settingsLocation: String?

  init(_ code: String, _ message: String, hint: String? = nil, settingsLocation: String? = nil) {
    self.code = code
    self.message = message
    self.hint = hint
    self.settingsLocation = settingsLocation
  }
}

let accessibilitySettingsPath = "System Settings > Privacy & Security > Accessibility"
let screenRecordingSettingsPath = "System Settings > Privacy & Security > Screen & System Audio Recording"

var elementCache: [String: AXUIElement] = [:]
var elementCacheOrder: [String] = []
var windowCache: [String: (pid: pid_t, element: AXUIElement)] = [:]
var nextElementSeq = 1
var nextScreenshotSeq = 1

func cacheElement(_ el: AXUIElement) -> String {
  let id = "mac-el-\(nextElementSeq)"
  nextElementSeq += 1
  elementCache[id] = el
  elementCacheOrder.append(id)
  if elementCacheOrder.count > 5000 {
    let evictCount = elementCacheOrder.count - 4000
    for oldId in elementCacheOrder.prefix(evictCount) {
      elementCache.removeValue(forKey: oldId)
    }
    elementCacheOrder.removeFirst(evictCount)
  }
  return id
}

func requireAccessibility() throws {
  if !AXIsProcessTrusted() {
    throw HelperError(
      "PERMISSION_DENIED",
      "macOS Accessibility permission is not granted for this process.",
      hint: "Enable the terminal or Node app running desktop-a11y in System Settings, then retry.",
      settingsLocation: accessibilitySettingsPath
    )
  }
}

func axCopyAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
  if err == .success, let v = value {
    return v
  }
  return nil
}

func axIsSettable(_ el: AXUIElement, _ attr: String) -> Bool {
  var settable: DarwinBoolean = false
  let err = AXUIElementIsAttributeSettable(el, attr as CFString, &settable)
  return err == .success && settable.boolValue
}

func axActionNames(_ el: AXUIElement) -> [String] {
  var names: CFArray?
  let err = AXUIElementCopyActionNames(el, &names)
  if err == .success, let arr = names as? [String] {
    return arr
  }
  return []
}

func axBounds(_ el: AXUIElement) -> [String: Int]? {
  guard let posVal = axCopyAttr(el, kAXPositionAttribute),
        let sizeVal = axCopyAttr(el, kAXSizeAttribute) else {
    return nil
  }
  var pt = CGPoint.zero
  var sz = CGSize.zero
  guard AXValueGetValue(posVal as! AXValue, .cgPoint, &pt),
        AXValueGetValue(sizeVal as! AXValue, .cgSize, &sz),
        sz.width > 0, sz.height > 0 else {
    return nil
  }
  return [
    "x": Int(pt.x.rounded()),
    "y": Int(pt.y.rounded()),
    "width": Int(sz.width.rounded()),
    "height": Int(sz.height.rounded()),
  ]
}

func allScreenCgRects() -> [CGRect] {
  let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
  return NSScreen.screens.map { scr in
    let f = scr.frame
    let cgY = primaryHeight - (f.origin.y + f.size.height)
    return CGRect(x: f.origin.x, y: cgY, width: f.size.width, height: f.size.height)
  }
}

func dictToCgRect(_ b: [String: Int]) -> CGRect {
  return CGRect(x: b["x"] ?? 0, y: b["y"] ?? 0, width: b["width"] ?? 0, height: b["height"] ?? 0)
}

func isRectOffscreen(_ b: [String: Int], clipRect: CGRect? = nil) -> Bool {
  let rect = dictToCgRect(b)
  if rect.width <= 0 || rect.height <= 0 { return true }
  if let clip = clipRect, !clip.intersects(rect) { return true }
  let screens = allScreenCgRects()
  if screens.isEmpty { return false }
  return !screens.contains { $0.intersects(rect) }
}

func mapRole(_ axRole: String) -> String {
  switch axRole {
  case "AXWindow": return "window"
  case "AXButton", "AXMenuButton": return "button"
  case "AXCheckBox": return "checkbox"
  case "AXRadioButton": return "radio"
  case "AXTextField", "AXTextArea", "AXSearchField": return "text_input"
  case "AXList": return "list"
  case "AXTable": return "table"
  case "AXRow": return "row"
  case "AXOutline": return "tree"
  case "AXMenu", "AXMenuBar": return "menu"
  case "AXMenuItem", "AXMenuBarItem": return "menu_item"
  case "AXTabGroup": return "tab_list"
  case "AXTab": return "tab"
  case "AXLink": return "link"
  case "AXImage": return "image"
  case "AXStaticText": return "text"
  case "AXToolbar": return "toolbar"
  case "AXScrollBar": return "scroll_bar"
  case "AXSheet", "AXDialog": return "dialog"
  case "AXComboBox", "AXPopUpButton": return "combo_box"
  case "AXSlider": return "slider"
  case "AXGroup", "AXScrollArea", "AXSplitGroup": return "group"
  default: return "other"
  }
}

func serializeElement(_ el: AXUIElement, registerId: Bool, existingId: String? = nil, clipRect: CGRect? = nil) -> [String: Any] {
  let id = existingId ?? (registerId ? cacheElement(el) : "mac-tmp")
  let axRole = (axCopyAttr(el, kAXRoleAttribute) as? String) ?? "AXUnknown"
  let title = (axCopyAttr(el, kAXTitleAttribute) as? String)
    ?? (axCopyAttr(el, kAXDescriptionAttribute) as? String)
    ?? (axCopyAttr(el, kAXPlaceholderValueAttribute) as? String)
    ?? ""

  var states: [String] = []
  let enabled = (axCopyAttr(el, kAXEnabledAttribute) as? Bool) ?? true
  states.append(enabled ? "enabled" : "disabled")
  if (axCopyAttr(el, kAXFocusedAttribute) as? Bool) == true { states.append("focused") }
  if axRole == "AXSecureTextField" || ((axCopyAttr(el, kAXSubroleAttribute) as? String) ?? "") == "AXSecureTextField" {
    states.append("password")
  }
  if (axCopyAttr(el, kAXSelectedAttribute) as? Bool) == true { states.append("selected") }
  if let expanded = axCopyAttr(el, kAXExpandedAttribute) as? Bool {
    states.append(expanded ? "expanded" : "collapsed")
  } else if let disclosing = axCopyAttr(el, kAXDisclosingAttribute) as? Bool {
    states.append(disclosing ? "expanded" : "collapsed")
  }

  var valueStr: String? = nil
  if let v = axCopyAttr(el, kAXValueAttribute) {
    if let s = v as? String {
      valueStr = s
    } else if let n = v as? NSNumber {
      if axRole == "AXCheckBox" || axRole == "AXRadioButton" {
        if n.intValue != 0 { states.append("checked") }
      }
      valueStr = n.stringValue
    }
  }

  let axActions = Set(axActionNames(el))
  var actions: [String] = []
  if axActions.contains(kAXPressAction) || axActions.contains(kAXConfirmAction) {
    if axRole == "AXCheckBox" {
      actions.append("toggle")
    }
    actions.append("press")
  }
  if axIsSettable(el, kAXValueAttribute) {
    actions.append("set_value")
  } else if axRole == "AXTextField" || axRole == "AXTextArea" || axRole == "AXSearchField" {
    states.append("readonly")
  }
  if axIsSettable(el, kAXSelectedAttribute) {
    actions.append("select")
  }
  if axIsSettable(el, kAXExpandedAttribute) || axIsSettable(el, kAXDisclosingAttribute) {
    actions.append("expand")
    actions.append("collapse")
  }
  if axRole == "AXScrollArea" || axRole == "AXScrollBar" || axActions.contains("AXScrollToVisible") {
    actions.append("scroll")
  }
  if axIsSettable(el, kAXFocusedAttribute) {
    actions.append("focus")
  }

  var dict: [String: Any] = [
    "elementId": id,
    "name": title,
    "role": mapRole(axRole),
    "nativeRole": axRole,
    "states": states,
    "supportedActions": actions,
  ]
  if let v = valueStr { dict["value"] = v }
  let isHidden = (axCopyAttr(el, kAXHiddenAttribute) as? Bool) == true
  if let b = axBounds(el) {
    dict["bounds"] = b
    if isHidden || isRectOffscreen(b, clipRect: clipRect) {
      states.append("offscreen")
      dict["states"] = states
    }
  } else if isHidden {
    states.append("offscreen")
    dict["states"] = states
  }
  return dict
}

func buildWindowInfo(pid: pid_t, appName: String, winEl: AXUIElement, windowId: String, frontPid: pid_t) -> [String: Any] {
  let winId = windowId
  windowCache[winId] = (pid: pid, element: winEl)
  let title = (axCopyAttr(winEl, kAXTitleAttribute) as? String) ?? appName
  let isMinimized = (axCopyAttr(winEl, kAXMinimizedAttribute) as? Bool) ?? false
  let isMain = (axCopyAttr(winEl, kAXMainAttribute) as? Bool) ?? false
  let isFocused = (pid == frontPid) && isMain && !isMinimized
  var dict: [String: Any] = [
    "windowId": winId,
    "appName": appName,
    "pid": Int(pid),
    "title": title,
    "isFocused": isFocused,
    "isMinimized": isMinimized,
  ]
  if let b = axBounds(winEl) { dict["bounds"] = b }
  return dict
}

func listWindows(includeMinimized: Bool) throws -> [[String: Any]] {
  try requireAccessibility()
  let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
  var result: [[String: Any]] = []
  for app in NSWorkspace.shared.runningApplications {
    if app.activationPolicy != .regular { continue }
    let pid = app.processIdentifier
    let appName = app.localizedName ?? "Unknown"
    let axApp = AXUIElementCreateApplication(pid)
    guard let windows = axCopyAttr(axApp, kAXWindowsAttribute) as? [AXUIElement] else { continue }
    for (idx, w) in windows.enumerated() {
      let info = buildWindowInfo(pid: pid, appName: appName, winEl: w, windowId: "mac-\(pid)-\(idx)", frontPid: frontPid)
      if !includeMinimized && (info["isMinimized"] as? Bool == true) { continue }
      result.append(info)
    }
  }
  return result
}

func resolveWindow(_ windowId: String?) throws -> (pid: pid_t, appName: String, windowId: String, element: AXUIElement) {
  try requireAccessibility()
  let frontApp = NSWorkspace.shared.frontmostApplication
  let frontPid = frontApp?.processIdentifier ?? -1

  if let wid = windowId, !wid.isEmpty {
    if let cached = windowCache[wid] {
      let appName = NSRunningApplication(processIdentifier: cached.pid)?.localizedName ?? "Unknown"
      return (cached.pid, appName, wid, cached.element)
    }
    _ = try listWindows(includeMinimized: true)
    if let cached = windowCache[wid] {
      let appName = NSRunningApplication(processIdentifier: cached.pid)?.localizedName ?? "Unknown"
      return (cached.pid, appName, wid, cached.element)
    }
    throw HelperError("WINDOW_NOT_FOUND", "Window not found: \(wid)", hint: "Call list_windows to get active windowIds.")
  }

  guard let app = frontApp else {
    throw HelperError("WINDOW_NOT_FOUND", "No frontmost application found.")
  }
  let axApp = AXUIElementCreateApplication(frontPid)
  let appWindows = (axCopyAttr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
  if let focusedWin = axCopyAttr(axApp, kAXFocusedWindowAttribute) {
    let winEl = focusedWin as! AXUIElement
    let matchedIdx = appWindows.firstIndex(where: { CFEqual($0, winEl) }) ?? 0
    let wid = "mac-\(frontPid)-\(matchedIdx)"
    windowCache[wid] = (pid: frontPid, element: winEl)
    return (frontPid, app.localizedName ?? "Unknown", wid, winEl)
  }
  if let windows = axCopyAttr(axApp, kAXWindowsAttribute) as? [AXUIElement], let first = windows.first {
    let wid = "mac-\(frontPid)-0"
    windowCache[wid] = (pid: frontPid, element: first)
    return (frontPid, app.localizedName ?? "Unknown", wid, first)
  }
  throw HelperError("WINDOW_NOT_FOUND", "Frontmost application has no accessible windows.")
}

func walkTree(_ el: AXUIElement, depth: Int, maxDepth: Int, budget: inout Int, clipRect: CGRect? = nil) -> [String: Any]? {
  if budget <= 0 { return nil }
  budget -= 1
  var dict = serializeElement(el, registerId: true, clipRect: clipRect)
  var nextClip = clipRect
  let axRole = (axCopyAttr(el, kAXRoleAttribute) as? String) ?? ""
  if axRole == "AXWindow" || axRole == "AXScrollArea", let b = axBounds(el) {
    let r = dictToCgRect(b)
    nextClip = (clipRect != nil) ? clipRect!.intersection(r) : r
  }
  if depth < maxDepth && budget > 0 {
    if let children = axCopyAttr(el, kAXChildrenAttribute) as? [AXUIElement], !children.isEmpty {
      var childDicts: [[String: Any]] = []
      for child in children {
        if budget <= 0 { break }
        if let cd = walkTree(child, depth: depth + 1, maxDepth: maxDepth, budget: &budget, clipRect: nextClip) {
          childDicts.append(cd)
        }
      }
      if !childDicts.isEmpty {
        dict["children"] = childDicts
      }
    }
  }
  return dict
}

func readTree(_ p: [String: Any]) throws -> [String: Any] {
  try requireAccessibility()
  let windowId = p["windowId"] as? String
  let rootElementId = p["rootElementId"] as? String
  let maxDepth = (p["maxDepth"] as? Int) ?? 6
  let maxElements = (p["maxElements"] as? Int) ?? 150
  let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1

  let resolved = try resolveWindow(windowId)
  let rootEl: AXUIElement
  if let rid = rootElementId, !rid.isEmpty {
    guard let cached = elementCache[rid] else {
      throw HelperError("ELEMENT_STALE", "rootElementId not found: \(rid)")
    }
    rootEl = cached
  } else {
    rootEl = resolved.element
  }

  var budget = min(max(maxElements * 2, 200), 1200)
  var elements: [[String: Any]] = []
  if let rootNode = walkTree(rootEl, depth: 1, maxDepth: maxDepth, budget: &budget) {
    elements.append(rootNode)
  }

  let winInfo = buildWindowInfo(
    pid: resolved.pid,
    appName: resolved.appName,
    winEl: resolved.element,
    windowId: resolved.windowId,
    frontPid: frontPid
  )
  return ["window": winInfo, "elements": elements]
}

func findElements(_ p: [String: Any]) throws -> [String: Any] {
  try requireAccessibility()
  let windowId = p["windowId"] as? String
  let nameQuery = (p["name"] as? String)?.lowercased()
  let roleQuery = p["role"] as? String
  let maxResults = (p["maxResults"] as? Int) ?? 25

  let resolved = try resolveWindow(windowId)
  var queue: [AXUIElement] = [resolved.element]
  var matches: [[String: Any]] = []
  var truncated = false
  var visited = 0

  while !queue.isEmpty && visited < 1500 {
    let cur = queue.removeFirst()
    visited += 1
    let axRole = (axCopyAttr(cur, kAXRoleAttribute) as? String) ?? "AXUnknown"
    let role = mapRole(axRole)
    let title = ((axCopyAttr(cur, kAXTitleAttribute) as? String)
      ?? (axCopyAttr(cur, kAXDescriptionAttribute) as? String)
      ?? "").lowercased()
    let roleOk = (roleQuery == nil || roleQuery!.isEmpty || role == roleQuery!)
    let nameOk = (nameQuery == nil || nameQuery!.isEmpty || title.contains(nameQuery!))
    if roleOk && nameOk {
      if matches.count >= maxResults {
        truncated = true
        break
      }
      matches.append(serializeElement(cur, registerId: true))
    }
    if let children = axCopyAttr(cur, kAXChildrenAttribute) as? [AXUIElement] {
      queue.append(contentsOf: children)
    }
  }

  return ["windowId": resolved.windowId, "matches": matches, "truncated": truncated]
}

func readElement(_ elementId: String) throws -> Any {
  try requireAccessibility()
  guard let el = elementCache[elementId] else {
    return NSNull()
  }
  var roleRef: CFTypeRef?
  if AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleRef) != .success {
    elementCache.removeValue(forKey: elementId)
    return NSNull()
  }
  return serializeElement(el, registerId: false, existingId: elementId)
}

func performAct(_ p: [String: Any]) throws -> [String: Any] {
  try requireAccessibility()
  guard let elementId = p["elementId"] as? String,
        let action = p["action"] as? String,
        let el = elementCache[elementId] else {
    throw HelperError("ELEMENT_STALE", "Element not found.")
  }

  switch action {
  case "press", "toggle":
    let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
    if err != .success {
      throw HelperError("ACTION_FAILED", "AXPress failed with code \(err.rawValue).")
    }
    return ["usedCursor": false]
  case "set_value":
    let val = (p["value"] as? String) ?? ""
    let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, val as CFTypeRef)
    if err != .success {
      throw HelperError("ACTION_FAILED", "AXSetValue failed with code \(err.rawValue).")
    }
    // Leave the caret at the end of the new value so a following insert appends there.
    setSelectedRange(el, location: val.utf16.count, length: 0)
    return ["usedCursor": false]
  case "select":
    let err = AXUIElementSetAttributeValue(el, kAXSelectedAttribute as CFString, kCFBooleanTrue)
    if err != .success {
      throw HelperError("ACTION_FAILED", "AXSelected failed with code \(err.rawValue).")
    }
    return ["usedCursor": false]
  case "expand":
    let attr = axIsSettable(el, kAXExpandedAttribute) ? kAXExpandedAttribute : kAXDisclosingAttribute
    let err = AXUIElementSetAttributeValue(el, attr as CFString, kCFBooleanTrue)
    if err != .success {
      throw HelperError("ACTION_FAILED", "Expand failed with code \(err.rawValue).")
    }
    return ["usedCursor": false]
  case "collapse":
    let attr = axIsSettable(el, kAXExpandedAttribute) ? kAXExpandedAttribute : kAXDisclosingAttribute
    let err = AXUIElementSetAttributeValue(el, attr as CFString, kCFBooleanFalse)
    if err != .success {
      throw HelperError("ACTION_FAILED", "Collapse failed with code \(err.rawValue).")
    }
    return ["usedCursor": false]
  case "focus":
    let err = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    if err != .success {
      throw HelperError("ACTION_FAILED", "AXFocused failed with code \(err.rawValue).")
    }
    return ["usedCursor": false]
  case "scroll":
    let dir = (p["direction"] as? String) ?? "down"
    let amount = Int32((p["amount"] as? Int) ?? 3)
    let scrollBarAttr = (dir == "left" || dir == "right") ? kAXHorizontalScrollBarAttribute : kAXVerticalScrollBarAttribute
    if let sbObj = axCopyAttr(el, scrollBarAttr) {
      let sb = sbObj as! AXUIElement
      let sbAction = (dir == "up" || dir == "left") ? kAXDecrementAction : kAXIncrementAction
      var okAny = false
      for _ in 0..<max(1, Int(amount)) {
        if AXUIElementPerformAction(sb, sbAction as CFString) == .success {
          okAny = true
        }
      }
      if okAny {
        return ["usedCursor": false]
      }
    }
    if let b = axBounds(el) {
      let cx = Double(b["x"]! + b["width"]! / 2)
      let cy = Double(b["y"]! + b["height"]! / 2)
      postScroll(x: cx, y: cy, direction: dir, amount: amount)
      return ["usedCursor": true]
    }
    if axActionNames(el).contains("AXScrollToVisible"),
       AXUIElementPerformAction(el, "AXScrollToVisible" as CFString) == .success {
      return ["usedCursor": false]
    }
    throw HelperError("ACTION_FAILED", "Scroll failed: no accessibility scroll action or visible bounds.")
  default:
    throw HelperError("INVALID_INPUT", "Unknown action: \(action)")
  }
}

func setSelectedRange(_ el: AXUIElement, location: Int, length: Int) {
  guard axIsSettable(el, kAXSelectedTextRangeAttribute) else { return }
  var range = CFRange(location: location, length: length)
  guard let value = AXValueCreate(.cfRange, &range) else { return }
  AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, value)
}

func insertTextAtSelection(_ p: [String: Any]) throws -> [String: Any] {
  try requireAccessibility()
  guard let elementId = p["elementId"] as? String, !elementId.isEmpty else {
    throw HelperError("INVALID_INPUT", "elementId is required for insert_text.")
  }
  guard let el = elementCache[elementId] else {
    throw HelperError("ELEMENT_STALE", "Element not found.")
  }
  var roleRef: CFTypeRef?
  if AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleRef) != .success {
    elementCache.removeValue(forKey: elementId)
    throw HelperError("ELEMENT_STALE", "Element is no longer available.")
  }
  let text = (p["text"] as? String) ?? ""
  let roleNow = (axCopyAttr(el, kAXRoleAttribute) as? String) ?? ""
  let subroleNow = (axCopyAttr(el, kAXSubroleAttribute) as? String) ?? ""
  if roleNow == "AXSecureTextField" || subroleNow == "AXSecureTextField" {
    return ["inserted": false, "reason": "Secure text fields are not written through AXSelectedText"]
  }
  let selectedTextAttr = kAXSelectedTextAttribute as String
  guard axIsSettable(el, selectedTextAttr) else {
    return ["inserted": false, "reason": "AXSelectedText is not settable on this element"]
  }

  let before = axCopyAttr(el, kAXValueAttribute) as? String
  var expected: String? = nil
  var caretAfterInsert: Int? = nil
  var position = "caret"
  if let before = before,
     let rangeObj = axCopyAttr(el, kAXSelectedTextRangeAttribute),
     CFGetTypeID(rangeObj) == AXValueGetTypeID() {
    var range = CFRange(location: 0, length: 0)
    if AXValueGetValue((rangeObj as! AXValue), .cfRange, &range) {
      let units = Array(before.utf16)
      let loc = range.location
      let len = range.length
      if loc >= 0 && len >= 0 && loc + len <= units.count {
        let prefix = String(decoding: units[0..<loc], as: UTF16.self)
        let suffix = String(decoding: units[(loc + len)...], as: UTF16.self)
        expected = prefix + text + suffix
        caretAfterInsert = loc + text.utf16.count
        position = len > 0 ? "selection" : "caret"
      }
    }
  }

  let err = AXUIElementSetAttributeValue(el, selectedTextAttr as CFString, text as CFTypeRef)
  if err != .success {
    return ["inserted": false, "reason": "Setting AXSelectedText failed with code \(err.rawValue)"]
  }
  // Keep the caret right after the inserted text, in case the control does not move it there.
  if caretAfterInsert != nil {
    setSelectedRange(el, location: caretAfterInsert!, length: 0)
  }
  var result: [String: Any] = ["inserted": true, "method": "selected_text", "position": position]
  if let e = expected { result["expectedValue"] = e }
  return result
}

func typeUnicodeText(_ text: String) throws {
  try requireAccessibility()
  let utf16 = Array(text.utf16)
  guard let src = CGEventSource(stateID: .hidSystemState) else {
    throw HelperError("ACTION_FAILED", "Failed to create CGEventSource.")
  }
  let chunkSize = 16
  var idx = 0
  while idx < utf16.count {
    let end = min(idx + chunkSize, utf16.count)
    var slice = Array(utf16[idx..<end])
    if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
       let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
      down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
      down.post(tap: .cghidEventTap)
      up.post(tap: .cghidEventTap)
    }
    idx = end
  }
}

func mapMacKeyCode(_ key: String) -> (keyCode: CGKeyCode?, flag: CGEventFlags?) {
  switch key.trimmingCharacters(in: .whitespaces).lowercased() {
  case "cmd", "command", "meta", "super": return (nil, .maskCommand)
  case "ctrl", "control": return (nil, .maskControl)
  case "alt", "option": return (nil, .maskAlternate)
  case "shift": return (nil, .maskShift)
  case "enter", "return": return (36, nil)
  case "tab": return (48, nil)
  case "space": return (49, nil)
  case "backspace": return (51, nil)
  case "esc", "escape": return (53, nil)
  case "delete", "del": return (117, nil)
  case "left", "arrowleft": return (123, nil)
  case "right", "arrowright": return (124, nil)
  case "down", "arrowdown": return (125, nil)
  case "up", "arrowup": return (126, nil)
  case "home": return (115, nil)
  case "end": return (119, nil)
  case "pageup": return (116, nil)
  case "pagedown": return (121, nil)
  case "a": return (0, nil); case "s": return (1, nil); case "d": return (2, nil); case "f": return (3, nil)
  case "h": return (4, nil); case "g": return (5, nil); case "z": return (6, nil); case "x": return (7, nil)
  case "c": return (8, nil); case "v": return (9, nil); case "b": return (11, nil); case "q": return (12, nil)
  case "w": return (13, nil); case "e": return (14, nil); case "r": return (15, nil); case "y": return (16, nil)
  case "t": return (17, nil); case "1": return (18, nil); case "2": return (19, nil); case "3": return (20, nil)
  case "4": return (21, nil); case "6": return (22, nil); case "5": return (23, nil); case "9": return (25, nil)
  case "7": return (26, nil); case "8": return (28, nil); case "0": return (29, nil); case "o": return (31, nil)
  case "u": return (32, nil); case "i": return (34, nil); case "p": return (35, nil); case "l": return (37, nil)
  case "j": return (38, nil); case "k": return (40, nil); case "n": return (45, nil); case "m": return (46, nil)
  case "f1": return (122, nil); case "f2": return (120, nil); case "f3": return (99, nil); case "f4": return (118, nil)
  case "f5": return (96, nil); case "f6": return (97, nil); case "f7": return (98, nil); case "f8": return (100, nil)
  case "f9": return (101, nil); case "f10": return (109, nil); case "f11": return (103, nil); case "f12": return (111, nil)
  case "-": return (27, nil); case "=": return (24, nil); case "[": return (33, nil); case "]": return (30, nil)
  case "\\": return (42, nil); case ";": return (41, nil); case "'": return (39, nil); case ",": return (43, nil)
  case ".": return (47, nil); case "/": return (44, nil); case "`": return (50, nil)
  default: return (nil, nil)
  }
}

func pressKeys(_ p: [String: Any]) throws {
  try requireAccessibility()
  guard let keys = p["keys"] as? [String], !keys.isEmpty else {
    throw HelperError("INVALID_INPUT", "keys array is required.")
  }
  var flags: CGEventFlags = []
  var keyCodes: [CGKeyCode] = []
  for k in keys {
    let mapped = mapMacKeyCode(k)
    if let f = mapped.flag {
      flags.insert(f)
    } else if let kc = mapped.keyCode {
      keyCodes.append(kc)
    } else {
      throw HelperError("INVALID_INPUT", "Unsupported key name: \(k)")
    }
  }
  guard let src = CGEventSource(stateID: .hidSystemState) else {
    throw HelperError("ACTION_FAILED", "Failed to create CGEventSource.")
  }
  for kc in keyCodes {
    if let down = CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: true),
       let up = CGEvent(keyboardEventSource: src, virtualKey: kc, keyDown: false) {
      down.flags = flags
      up.flags = flags
      down.post(tap: .cghidEventTap)
      up.post(tap: .cghidEventTap)
    }
  }
}

func openTarget(_ p: [String: Any]) throws -> [String: Any] {
  guard let target = p["target"] as? String, !target.isEmpty else {
    throw HelperError("INVALID_INPUT", "target is required.")
  }
  if target.hasPrefix("http://") || target.hasPrefix("https://"), let url = URL(string: target) {
    let ok = NSWorkspace.shared.open(url)
    return ["target": target, "launched": ok]
  }
  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
  if FileManager.default.fileExists(atPath: target) {
    proc.arguments = [target]
  } else {
    proc.arguments = ["-a", target]
  }
  if let extra = p["args"] as? [String], !extra.isEmpty {
    proc.arguments?.append("--args")
    proc.arguments?.append(contentsOf: extra)
  }
  try proc.run()
  proc.waitUntilExit()
  if proc.terminationStatus != 0 {
    throw HelperError("ACTION_FAILED", "Failed to open target: \(target)")
  }
  return ["target": target, "launched": true]
}

func focusWindow(_ windowId: String) throws -> [String: Any] {
  let resolved = try resolveWindow(windowId)
  if let app = NSRunningApplication(processIdentifier: resolved.pid) {
    app.activate()
  }
  AXUIElementPerformAction(resolved.element, kAXRaiseAction as CFString)
  let title = (axCopyAttr(resolved.element, kAXTitleAttribute) as? String) ?? resolved.appName
  return ["windowId": windowId, "focused": true, "title": title]
}

func captureScreenshot(_ p: [String: Any]) throws -> [String: Any] {
  if !CGPreflightScreenCaptureAccess() {
    throw HelperError(
      "PERMISSION_DENIED",
      "macOS Screen Recording permission is not granted for this process.",
      hint: "Enable the terminal or Node app running desktop-a11y in Screen & System Audio Recording, then restart it.",
      settingsLocation: screenRecordingSettingsPath
    )
  }
  let target = (p["target"] as? String) ?? "full"
  let windowId = p["windowId"] as? String
  let tmpPath = NSTemporaryDirectory() + "dcm-shot-\(UUID().uuidString).png"
  defer { try? FileManager.default.removeItem(atPath: tmpPath) }

  var args = ["-x", "-t", "png"]
  var originX = 0
  var originY = 0
  var pointWidth = 0.0
  if target == "window" {
    let resolved = try resolveWindow(windowId)
    guard let b = axBounds(resolved.element) else {
      throw HelperError("ACTION_FAILED", "Window has no visible bounds.")
    }
    originX = b["x"]!
    originY = b["y"]!
    pointWidth = Double(b["width"]!)
    args.append(contentsOf: ["-R", "\(originX),\(originY),\(b["width"]!),\(b["height"]!)"])
  } else if target == "region", let reg = p["region"] as? [String: Any] {
    originX = (reg["x"] as? Int) ?? 0
    originY = (reg["y"] as? Int) ?? 0
    let w = (reg["width"] as? Int) ?? 1
    let h = (reg["height"] as? Int) ?? 1
    pointWidth = Double(w)
    args.append(contentsOf: ["-R", "\(originX),\(originY),\(w),\(h)"])
  } else {
    let screenRects = allScreenCgRects()
    if let first = screenRects.first {
      let union = screenRects.dropFirst().reduce(first) { $0.union($1) }
      originX = Int(union.origin.x.rounded(.down))
      originY = Int(union.origin.y.rounded(.down))
      let w = Int(union.size.width.rounded(.up))
      let h = Int(union.size.height.rounded(.up))
      pointWidth = Double(w)
      args.append(contentsOf: ["-R", "\(originX),\(originY),\(w),\(h)"])
    }
  }
  args.append(tmpPath)

  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  proc.arguments = args
  try proc.run()
  proc.waitUntilExit()
  guard proc.terminationStatus == 0,
        let data = try? Data(contentsOf: URL(fileURLWithPath: tmpPath)),
        let img = NSImage(data: data),
        let rep = img.representations.first else {
    throw HelperError("ACTION_FAILED", "screencapture failed.")
  }

  let pixelW = rep.pixelsWide > 0 ? rep.pixelsWide : Int(img.size.width)
  let pixelH = rep.pixelsHigh > 0 ? rep.pixelsHigh : Int(img.size.height)
  let scaleFactor = (pointWidth > 0 && pixelW > 0)
    ? (pointWidth / Double(pixelW))
    : (1.0 / Double(NSScreen.main?.backingScaleFactor ?? 1.0))
  let shotId = "mac-shot-\(nextScreenshotSeq)"
  nextScreenshotSeq += 1

  var meta: [String: Any] = [
    "screenshotId": shotId,
    "target": target,
    "width": pixelW,
    "height": pixelH,
    "originX": originX,
    "originY": originY,
    "scaleFactor": scaleFactor,
    "capturedAt": ISO8601DateFormatter().string(from: Date()),
  ]
  if let wid = windowId, !wid.isEmpty { meta["windowId"] = wid }
  return [
    "metadata": meta,
    "mimeType": "image/png",
    "base64Png": data.base64EncodedString(),
  ]
}

func postScroll(x: Double, y: Double, direction: String, amount: Int32) {
  let pt = CGPoint(x: x, y: y)
  if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
    move.post(tap: .cghidEventTap)
  }
  let dy: Int32 = direction == "up" ? amount : (direction == "down" ? -amount : 0)
  let dx: Int32 = direction == "left" ? amount : (direction == "right" ? -amount : 0)
  if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
    ev.post(tap: .cghidEventTap)
  }
}

func performPointer(_ p: [String: Any]) throws {
  try requireAccessibility()
  let action = (p["action"] as? String) ?? "click"
  let x = Double((p["screenX"] as? Int) ?? 0)
  let y = Double((p["screenY"] as? Int) ?? 0)
  let pt = CGPoint(x: x, y: y)

  switch action {
  case "move":
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
  case "click":
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
  case "double_click":
    for clickState in Int64(1)...Int64(2) {
      let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)
      let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)
      down?.setIntegerValueField(.mouseEventClickState, value: clickState)
      up?.setIntegerValueField(.mouseEventClickState, value: clickState)
      down?.post(tap: .cghidEventTap)
      up?.post(tap: .cghidEventTap)
    }
  case "right_click":
    CGEvent(mouseEventSource: nil, mouseType: .rightMouseDown, mouseCursorPosition: pt, mouseButton: .right)?.post(tap: .cghidEventTap)
    CGEvent(mouseEventSource: nil, mouseType: .rightMouseUp, mouseCursorPosition: pt, mouseButton: .right)?.post(tap: .cghidEventTap)
  case "drag":
    let tx = Double((p["toScreenX"] as? Int) ?? Int(x))
    let ty = Double((p["toScreenY"] as? Int) ?? Int(y))
    let endPt = CGPoint(x: tx, y: ty)
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(30_000)
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: endPt, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(30_000)
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: endPt, mouseButton: .left)?.post(tap: .cghidEventTap)
  case "scroll":
    let dir = (p["direction"] as? String) ?? "down"
    let amount = Int32((p["amount"] as? Int) ?? 3)
    postScroll(x: x, y: y, direction: dir, amount: amount)
  default:
    throw HelperError("INVALID_INPUT", "Unknown pointer action: \(action)")
  }
}

func getStatus() -> [String: Any] {
  let axGranted = AXIsProcessTrusted()
  let srGranted = CGPreflightScreenCaptureAccess()
  return [
    "backendReady": axGranted,
    "permissions": [
      "accessibility": [
        "granted": axGranted,
        "required": true,
        "settingsLocation": accessibilitySettingsPath,
        "note": axGranted
          ? "Accessibility permission is granted."
          : "Enable the terminal or Node app running desktop-a11y in Accessibility settings.",
      ],
      "screenRecording": [
        "granted": srGranted,
        "required": false,
        "settingsLocation": screenRecordingSettingsPath,
        "note": srGranted
          ? "Screen Recording permission is granted."
          : "Required only for screenshot vision fallback.",
      ],
    ],
  ]
}

func writeJson(_ obj: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
     let str = String(data: data, encoding: .utf8) {
    FileHandle.standardOutput.write((str + "\n").data(using: .utf8)!)
  }
}

while let line = readLine(strippingNewline: true) {
  if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
  var id = 0
  do {
    guard let data = line.data(using: .utf8),
          let req = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      continue
    }
    id = (req["id"] as? Int) ?? 0
    let method = (req["method"] as? String) ?? ""
    let p = (req["params"] as? [String: Any]) ?? [:]
    let result: Any
    switch method {
    case "list_windows":
      result = try listWindows(includeMinimized: (p["includeMinimized"] as? Bool) ?? true)
    case "read_tree":
      result = try readTree(p)
    case "find_elements":
      result = try findElements(p)
    case "read_element":
      result = try readElement((p["elementId"] as? String) ?? "")
    case "act":
      result = try performAct(p)
    case "type_text":
      try typeUnicodeText((p["text"] as? String) ?? "")
      result = ["ok": true]
    case "insert_text":
      result = try insertTextAtSelection(p)
    case "press_keys":
      try pressKeys(p)
      result = ["ok": true]
    case "open":
      result = try openTarget(p)
    case "focus_window":
      result = try focusWindow((p["windowId"] as? String) ?? "")
    case "screenshot":
      result = try captureScreenshot(p)
    case "pointer":
      try performPointer(p)
      result = ["ok": true]
    case "status":
      result = getStatus()
    default:
      throw HelperError("INVALID_INPUT", "Unknown method: \(method)")
    }
    writeJson(["id": id, "ok": true, "data": result])
  } catch let he as HelperError {
    var errObj: [String: Any] = ["code": he.code, "message": he.message]
    if let h = he.hint { errObj["hint"] = h }
    if let s = he.settingsLocation { errObj["settingsLocation"] = s }
    writeJson(["id": id, "ok": false, "error": errObj])
  } catch {
    writeJson(["id": id, "ok": false, "error": ["code": "ACTION_FAILED", "message": error.localizedDescription]])
  }
}
