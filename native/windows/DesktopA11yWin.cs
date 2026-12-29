using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using System.Windows.Forms;

namespace DesktopA11yWin {
  internal static class NativeMethods {
    [DllImport("user32.dll")]
    internal static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("user32.dll")]
    internal static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    internal static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    internal static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    internal static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    internal static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    internal static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);

    [DllImport("user32.dll")]
    internal static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    internal static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("kernel32.dll")]
    internal static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    internal static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll", SetLastError = true)]
    internal static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    internal static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool CloseHandle(IntPtr hObject);

    internal const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    internal const int SW_RESTORE = 9;
    internal const uint GA_ROOT = 2;
    internal const uint INPUT_MOUSE = 0;
    internal const uint INPUT_KEYBOARD = 1;
    internal const uint KEYEVENTF_KEYUP = 0x0002;
    internal const uint KEYEVENTF_UNICODE = 0x0004;
    internal const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    internal const uint MOUSEEVENTF_LEFTUP = 0x0004;
    internal const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    internal const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    internal const uint MOUSEEVENTF_WHEEL = 0x0800;
    internal const uint MOUSEEVENTF_HWHEEL = 0x01000;

    [StructLayout(LayoutKind.Sequential)]
    internal struct INPUT {
      public uint type;
      public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    internal struct InputUnion {
      [FieldOffset(0)] public MOUSEINPUT mi;
      [FieldOffset(0)] public KEYBDINPUT ki;
      [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct MOUSEINPUT {
      public int dx;
      public int dy;
      public uint mouseData;
      public uint dwFlags;
      public uint time;
      public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct KEYBDINPUT {
      public ushort wVk;
      public ushort wScan;
      public uint dwFlags;
      public uint time;
      public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct HARDWAREINPUT {
      public uint uMsg;
      public ushort wParamL;
      public ushort wParamH;
    }
  }

  internal sealed class Program {
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 64 * 1024 * 1024 };
    private static readonly Dictionary<string, AutomationElement> ElementCache = new Dictionary<string, AutomationElement>();
    private static readonly Queue<string> ElementCacheOrder = new Queue<string>();
    private static readonly Dictionary<string, AutomationElement> WindowCache = new Dictionary<string, AutomationElement>();
    private static int _nextElementSeq = 1;
    private static int _nextScreenshotSeq = 1;

    [STAThread]
    public static void Main() {
      try {
        NativeMethods.SetProcessDpiAwarenessContext(new IntPtr(-4));
      } catch {
        try { NativeMethods.SetProcessDPIAware(); } catch { }
      }

      Console.InputEncoding = new UTF8Encoding(false);
      Console.OutputEncoding = new UTF8Encoding(false);

      string line;
      while ((line = Console.ReadLine()) != null) {
        if (string.IsNullOrWhiteSpace(line)) continue;
        int id = 0;
        try {
          var req = Json.Deserialize<Dictionary<string, object>>(line);
          if (req == null) continue;
          id = req.ContainsKey("id") ? Convert.ToInt32(req["id"]) : 0;
          var method = req.ContainsKey("method") ? Convert.ToString(req["method"]) : "";
          var p = req.ContainsKey("params") && req["params"] is Dictionary<string, object>
            ? (Dictionary<string, object>)req["params"]
            : new Dictionary<string, object>();

          var data = Dispatch(method, p);
          WriteResponse(new Dictionary<string, object> {
            { "id", id },
            { "ok", true },
            { "data", data }
          });
        } catch (HelperException hex) {
          WriteResponse(new Dictionary<string, object> {
            { "id", id },
            { "ok", false },
            { "error", new Dictionary<string, object> {
                { "code", hex.Code },
                { "message", hex.Message },
                { "hint", hex.Hint }
              }
            }
          });
        } catch (UnauthorizedAccessException uae) {
          WriteResponse(new Dictionary<string, object> {
            { "id", id },
            { "ok", false },
            { "error", new Dictionary<string, object> {
                { "code", "ELEVATED_TARGET" },
                { "message", "Target window or element may be running with elevated (Administrator) privileges: " + uae.Message },
                { "hint", "Windows UIPI blocks standard-privilege processes from controlling elevated apps." }
              }
            }
          });
        } catch (ElementNotAvailableException) {
          WriteResponse(new Dictionary<string, object> {
            { "id", id },
            { "ok", false },
            { "error", new Dictionary<string, object> {
                { "code", "ELEMENT_STALE" },
                { "message", "The target UI Automation element is no longer available." },
                { "hint", "Call read_tree or find_elements again to obtain a fresh elementId." }
              }
            }
          });
        } catch (Exception ex) {
          WriteResponse(new Dictionary<string, object> {
            { "id", id },
            { "ok", false },
            { "error", new Dictionary<string, object> {
                { "code", "ACTION_FAILED" },
                { "message", ex.Message }
              }
            }
          });
        }
      }
    }

    private sealed class HelperException : Exception {
      public readonly string Code;
      public readonly string Hint;
      public HelperException(string code, string message, string hint = null) : base(message) {
        Code = code;
        Hint = hint;
      }
    }

    private static void WriteResponse(Dictionary<string, object> payload) {
      Console.Out.WriteLine(Json.Serialize(payload));
      Console.Out.Flush();
    }

    private static string GetStr(Dictionary<string, object> p, string key, string def = null) {
      if (!p.ContainsKey(key) || p[key] == null) return def;
      return Convert.ToString(p[key]);
    }

    private static int GetInt(Dictionary<string, object> p, string key, int def = 0) {
      if (!p.ContainsKey(key) || p[key] == null) return def;
      return Convert.ToInt32(p[key]);
    }

    private static bool GetBool(Dictionary<string, object> p, string key, bool def = false) {
      if (!p.ContainsKey(key) || p[key] == null) return def;
      return Convert.ToBoolean(p[key]);
    }

    private static string NormalizeNewlines(string s) {
      return s == null ? null : s.Replace("\r\n", "\n").Replace("\r", "\n");
    }

    private static int MapNormalizedIndex(string original, int normalizedIndex) {
      var i = 0;
      var n = 0;
      while (i < original.Length && n < normalizedIndex) {
        if (original[i] == '\r' && i + 1 < original.Length && original[i + 1] == '\n') i += 2;
        else i += 1;
        n += 1;
      }
      return i;
    }

    private static string ReadElementText(AutomationElement el, out ValuePattern writableValue) {
      writableValue = null;
      object patObj;
      if (el.TryGetCurrentPattern(ValuePattern.Pattern, out patObj)) {
        var vp = (ValuePattern)patObj;
        if (!vp.Current.IsReadOnly) writableValue = vp;
        return vp.Current.Value ?? "";
      }
      if (el.TryGetCurrentPattern(TextPattern.Pattern, out patObj)) {
        try {
          return ((TextPattern)patObj).DocumentRange.GetText(-1) ?? "";
        } catch { }
      }
      return null;
    }

    // ValuePattern.SetValue moves the caret to the start of the text in some controls (observed in
    // Windows 11 Notepad). Put the caret back at the requested UTF-16 offset through TextPattern so a
    // following insert lands where the user expects. Best effort: failures are ignored.
    private static int PrefixLength(TextPattern tp, int chars) {
      var probe = tp.DocumentRange.Clone();
      probe.MoveEndpointByRange(TextPatternRangeEndpoint.End, probe, TextPatternRangeEndpoint.Start);
      if (chars > 0) probe.MoveEndpointByUnit(TextPatternRangeEndpoint.End, TextUnit.Character, chars);
      return NormalizeNewlines(probe.GetText(-1) ?? "").Length;
    }

    private static void PlaceCaretAt(AutomationElement el, string value, int utf16Offset) {
      object patObj;
      if (!el.TryGetCurrentPattern(TextPattern.Pattern, out patObj)) return;
      try {
        var tp = (TextPattern)patObj;
        // Find the character count whose document prefix matches the requested prefix. Controls differ in
        // how they store line breaks (Windows 11 Notepad turns CRLF and LF into CR), so compare the text
        // instead of assuming a character count.
        var want = NormalizeNewlines(value.Substring(0, Math.Min(utf16Offset, value.Length)));
        var docLen = NormalizeNewlines(tp.DocumentRange.GetText(-1) ?? "").Length;
        int chars = Math.Min(want.Length, docLen);
        // Step back while the prefix is longer than requested, then forward while it is shorter.
        while (chars > 0 && PrefixLength(tp, chars) > want.Length) chars -= 1;
        while (chars < docLen && PrefixLength(tp, chars) < want.Length) chars += 1;
        var r = tp.DocumentRange.Clone();
        r.MoveEndpointByRange(TextPatternRangeEndpoint.End, r, TextPatternRangeEndpoint.Start);
        if (chars > 0) r.MoveEndpointByUnit(TextPatternRangeEndpoint.End, TextUnit.Character, chars);
        r.MoveEndpointByRange(TextPatternRangeEndpoint.Start, r, TextPatternRangeEndpoint.End);
        r.Select();
      } catch { }
    }

    // Finds the selection offsets (in UTF-16 units of the normalized text) through TextPattern.
    private static bool TryGetSelectionOffsets(AutomationElement el, string normalizedCurrent, out int start, out int end) {
      start = normalizedCurrent.Length;
      end = normalizedCurrent.Length;
      object patObj;
      if (!el.TryGetCurrentPattern(TextPattern.Pattern, out patObj)) return false;
      try {
        var tp = (TextPattern)patObj;
        var sels = tp.GetSelection();
        if (sels == null || sels.Length == 0) return false;
        var sel = sels[0];
        var doc = tp.DocumentRange;
        var prefixRange = doc.Clone();
        prefixRange.MoveEndpointByRange(TextPatternRangeEndpoint.End, sel, TextPatternRangeEndpoint.Start);
        var prefix = NormalizeNewlines(prefixRange.GetText(-1) ?? "");
        var selected = NormalizeNewlines(sel.GetText(-1) ?? "");
        if (prefix.Length > normalizedCurrent.Length) return false;
        if (string.CompareOrdinal(normalizedCurrent, 0, prefix, 0, prefix.Length) != 0) return false;
        start = prefix.Length;
        end = Math.Min(normalizedCurrent.Length, start + selected.Length);
        return true;
      } catch {
        return false;
      }
    }

    // Inserts text at the caret/selection through accessibility (ValuePattern), preserving surrounding text.
    // Returns inserted=false when the element cannot be written through accessibility, so the caller can fall back to the keyboard.
    private static Dictionary<string, object> InsertText(Dictionary<string, object> p) {
      var elementId = GetStr(p, "elementId");
      var text = GetStr(p, "text", "");
      if (string.IsNullOrEmpty(elementId) || !ElementCache.ContainsKey(elementId)) {
        throw new HelperException("ELEMENT_STALE", "Element not found: " + elementId);
      }
      var el = ElementCache[elementId];
      try {
        var _ = el.Current.ProcessId;
      } catch (ElementNotAvailableException) {
        ElementCache.Remove(elementId);
        throw new HelperException("ELEMENT_STALE", "Element is no longer available: " + elementId);
      }

      try {
        if (el.Current.IsPassword) {
          return new Dictionary<string, object> { { "inserted", false }, { "reason", "Password fields are not rewritten through accessibility" } };
        }
      } catch { }

      ValuePattern vp;
      var current = ReadElementText(el, out vp);
      if (vp == null) {
        return new Dictionary<string, object> { { "inserted", false }, { "reason", "Element has no writable ValuePattern" } };
      }
      if (current == null) current = "";
      var normalized = NormalizeNewlines(current);

      int start;
      int end;
      string position;
      string reason = null;
      if (TryGetSelectionOffsets(el, normalized, out start, out end)) {
        position = end > start ? "selection" : "caret";
      } else {
        start = normalized.Length;
        end = normalized.Length;
        position = "end";
        reason = "Selection range was not available; text was appended at the end.";
      }

      // Map normalized offsets back to the original string so existing line endings are preserved.
      var rawStart = MapNormalizedIndex(current, start);
      var rawEnd = MapNormalizedIndex(current, end);
      var lineBreak = current.Contains("\r\n") ? "\r\n" : (current.Contains("\r") && !current.Contains("\n") ? "\r" : "\n");
      var insert = NormalizeNewlines(text).Replace("\n", lineBreak);
      var expected = current.Substring(0, rawStart) + insert + current.Substring(rawEnd);
      try {
        vp.SetValue(expected);
        PlaceCaretAt(el, expected, rawStart + insert.Length);
      } catch (Exception ex) {
        return new Dictionary<string, object> { { "inserted", false }, { "reason", "ValuePattern.SetValue failed: " + ex.Message } };
      }
      var result = new Dictionary<string, object> {
        { "inserted", true },
        { "method", "accessibility" },
        { "position", position },
        { "expectedValue", expected }
      };
      if (reason != null) result["reason"] = reason;
      return result;
    }

    private static object Dispatch(string method, Dictionary<string, object> p) {
      switch (method) {
        case "list_windows":
          return ListWindows(GetBool(p, "includeMinimized", true));
        case "read_tree":
          return ReadTree(p);
        case "find_elements":
          return FindElements(p);
        case "read_element":
          return ReadElement(GetStr(p, "elementId"));
        case "act":
          return Act(p);
        case "insert_text":
          return InsertText(p);
        case "type_text":
          EnsureKeyboardTargetForeground(p);
          TypeUnicodeText(GetStr(p, "text", ""));
          return new Dictionary<string, object> { { "ok", true } };
        case "press_keys":
          ValidatePressKeys(p);
          EnsureKeyboardTargetForeground(p);
          PressKeys(p);
          return new Dictionary<string, object> { { "ok", true } };
        case "open":
          return OpenTarget(p);
        case "focus_window":
          return FocusWindow(GetStr(p, "windowId"));
        case "screenshot":
          return CaptureScreenshot(p);
        case "pointer":
          PerformPointer(p);
          return new Dictionary<string, object> { { "ok", true } };
        case "status":
          return GetStatus();
        default:
          throw new HelperException("INVALID_INPUT", "Unknown helper method: " + method);
      }
    }

    private static string CacheElement(AutomationElement el) {
      var id = "win-el-" + (_nextElementSeq++);
      ElementCache[id] = el;
      ElementCacheOrder.Enqueue(id);
      while ((ElementCache.Count > 5000 || ElementCacheOrder.Count > 5000) && ElementCacheOrder.Count > 0) {
        var oldest = ElementCacheOrder.Dequeue();
        ElementCache.Remove(oldest);
      }
      return id;
    }

    private static string WindowIdFor(AutomationElement win) {
      var hwnd = win.Current.NativeWindowHandle;
      var id = hwnd != 0 ? "win-" + hwnd.ToString("x") : "win-pid-" + win.Current.ProcessId;
      WindowCache[id] = win;
      return id;
    }

    private static string GetProcessName(int pid) {
      try {
        using (var proc = Process.GetProcessById(pid)) {
          return proc.ProcessName;
        }
      } catch {
        return "unknown";
      }
    }

    private static Dictionary<string, object> RectToDict(System.Windows.Rect r) {
      if (r.IsEmpty || double.IsInfinity(r.X) || double.IsNaN(r.X) || r.Width <= 0 || r.Height <= 0) {
        return null;
      }
      return new Dictionary<string, object> {
        { "x", (int)Math.Round(r.X) },
        { "y", (int)Math.Round(r.Y) },
        { "width", (int)Math.Round(r.Width) },
        { "height", (int)Math.Round(r.Height) }
      };
    }

    private static Dictionary<string, object> BuildWindowInfo(AutomationElement win, IntPtr fgHwnd) {
      var hwnd = new IntPtr(win.Current.NativeWindowHandle);
      var pid = win.Current.ProcessId;
      var title = win.Current.Name ?? "";
      var isMinimized = hwnd != IntPtr.Zero && NativeMethods.IsIconic(hwnd);
      var isFocused = hwnd != IntPtr.Zero && hwnd == fgHwnd;
      var info = new Dictionary<string, object> {
        { "windowId", WindowIdFor(win) },
        { "appName", GetProcessName(pid) },
        { "pid", pid },
        { "title", title },
        { "isFocused", isFocused },
        { "isMinimized", isMinimized }
      };
      var bounds = RectToDict(win.Current.BoundingRectangle);
      if (bounds != null) info["bounds"] = bounds;
      return info;
    }

    private static List<Dictionary<string, object>> ListWindows(bool includeMinimized) {
      var fg = NativeMethods.GetForegroundWindow();
      var list = new List<Dictionary<string, object>>();
      var children = AutomationElement.RootElement.FindAll(TreeScope.Children, Condition.TrueCondition);
      for (int i = 0; i < children.Count; i++) {
        try {
          var w = children[i];
          var ct = w.Current.ControlType;
          if (ct != ControlType.Window && ct != ControlType.Pane) continue;
          var title = w.Current.Name ?? "";
          if (string.IsNullOrWhiteSpace(title)) continue;
          var info = BuildWindowInfo(w, fg);
          if (!includeMinimized && (bool)info["isMinimized"]) continue;
          list.Add(info);
        } catch {
          // Skip transient windows
        }
      }
      return list;
    }

    private static AutomationElement ResolveWindow(string windowId) {
      if (!string.IsNullOrEmpty(windowId)) {
        if (WindowCache.ContainsKey(windowId)) {
          try {
            var cached = WindowCache[windowId];
            var _ = cached.Current.Name;
            return cached;
          } catch {
            WindowCache.Remove(windowId);
          }
        }
        if (windowId.StartsWith("win-") && !windowId.StartsWith("win-pid-")) {
          long hwndVal;
          if (long.TryParse(windowId.Substring(4), System.Globalization.NumberStyles.HexNumber, null, out hwndVal)) {
            try {
              var el = AutomationElement.FromHandle(new IntPtr(hwndVal));
              if (el != null) {
                WindowCache[windowId] = el;
                return el;
              }
            } catch { }
          }
        }
        throw new HelperException("WINDOW_NOT_FOUND", "Window not found: " + windowId, "Call list_windows to get active windowIds.");
      }

      var fg = NativeMethods.GetForegroundWindow();
      if (fg != IntPtr.Zero) {
        try {
          var fgEl = AutomationElement.FromHandle(fg);
          if (fgEl != null) return fgEl;
        } catch { }
      }
      throw new HelperException("WINDOW_NOT_FOUND", "No focused window was found.", "Pass an explicit windowId from list_windows.");
    }

    private static string MapRole(ControlType ct) {
      if (ct == ControlType.Window) return "window";
      if (ct == ControlType.Button || ct == ControlType.SplitButton) return "button";
      if (ct == ControlType.CheckBox) return "checkbox";
      if (ct == ControlType.RadioButton) return "radio";
      if (ct == ControlType.Edit || ct == ControlType.Document) return "text_input";
      if (ct == ControlType.List) return "list";
      if (ct == ControlType.ListItem) return "list_item";
      if (ct == ControlType.Table || ct == ControlType.DataGrid) return "table";
      if (ct == ControlType.DataItem) return "row";
      if (ct == ControlType.Tree) return "tree";
      if (ct == ControlType.TreeItem) return "tree_item";
      if (ct == ControlType.Menu || ct == ControlType.MenuBar) return "menu";
      if (ct == ControlType.MenuItem) return "menu_item";
      if (ct == ControlType.Tab) return "tab_list";
      if (ct == ControlType.TabItem) return "tab";
      if (ct == ControlType.Hyperlink) return "link";
      if (ct == ControlType.Image) return "image";
      if (ct == ControlType.Text) return "text";
      if (ct == ControlType.ToolBar) return "toolbar";
      if (ct == ControlType.ScrollBar) return "scroll_bar";
      if (ct == ControlType.ComboBox) return "combo_box";
      if (ct == ControlType.Slider) return "slider";
      if (ct == ControlType.Group || ct == ControlType.Pane) return "group";
      return "other";
    }

    private static Dictionary<string, object> SerializeElement(AutomationElement el, bool registerId, string existingId = null) {
      var id = existingId ?? (registerId ? CacheElement(el) : "win-tmp");
      var ct = el.Current.ControlType;
      var states = new List<string>();
      states.Add(el.Current.IsEnabled ? "enabled" : "disabled");
      if (el.Current.HasKeyboardFocus) states.Add("focused");
      if (el.Current.IsOffscreen) states.Add("offscreen");
      try { if (el.Current.IsPassword) states.Add("password"); } catch { }

      var actions = new List<string>();
      string value = null;

      object patObj;
      if (el.TryGetCurrentPattern(InvokePattern.Pattern, out patObj)) {
        actions.Add("press");
      }
      if (el.TryGetCurrentPattern(ValuePattern.Pattern, out patObj)) {
        var vp = (ValuePattern)patObj;
        value = vp.Current.Value;
        if (vp.Current.IsReadOnly) {
          states.Add("readonly");
        } else {
          actions.Add("set_value");
        }
      } else if (el.TryGetCurrentPattern(TextPattern.Pattern, out patObj)) {
        try {
          var tp = (TextPattern)patObj;
          var txt = tp.DocumentRange.GetText(-1);
          if (txt != null) value = txt;
        } catch { }
      }
      if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj)) {
        var sp = (SelectionItemPattern)patObj;
        if (sp.Current.IsSelected) states.Add("selected");
        actions.Add("select");
      }
      if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out patObj)) {
        var ep = (ExpandCollapsePattern)patObj;
        var st = ep.Current.ExpandCollapseState;
        if (st == ExpandCollapseState.Expanded) states.Add("expanded");
        else if (st == ExpandCollapseState.Collapsed) states.Add("collapsed");
        actions.Add("expand");
        actions.Add("collapse");
      }
      if (el.TryGetCurrentPattern(TogglePattern.Pattern, out patObj)) {
        var tp = (TogglePattern)patObj;
        if (tp.Current.ToggleState == ToggleState.On) states.Add("checked");
        actions.Add("toggle");
      }
      if (el.TryGetCurrentPattern(ScrollPattern.Pattern, out patObj) || el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out patObj)) {
        actions.Add("scroll");
      }
      if (el.Current.IsKeyboardFocusable) {
        actions.Add("focus");
      }

      var dict = new Dictionary<string, object> {
        { "elementId", id },
        { "name", el.Current.Name ?? "" },
        { "role", MapRole(ct) },
        { "nativeRole", ct.ProgrammaticName },
        { "states", states },
        { "supportedActions", actions }
      };
      if (value != null) dict["value"] = value;
      var bounds = RectToDict(el.Current.BoundingRectangle);
      if (bounds != null) dict["bounds"] = bounds;
      return dict;
    }

    private static Dictionary<string, object> WalkTree(AutomationElement el, int depth, int maxDepth, ref int budget) {
      if (budget <= 0) return null;
      budget--;
      var dict = SerializeElement(el, true);
      if (depth < maxDepth && budget > 0) {
        var children = new List<Dictionary<string, object>>();
        var walker = TreeWalker.ControlViewWalker;
        AutomationElement child = null;
        try { child = walker.GetFirstChild(el); } catch { child = null; }
        while (child != null && budget > 0) {
          try {
            var childDict = WalkTree(child, depth + 1, maxDepth, ref budget);
            if (childDict != null) children.Add(childDict);
          } catch { }
          try { child = walker.GetNextSibling(child); } catch { child = null; }
        }
        if (children.Count > 0) dict["children"] = children;
      }
      return dict;
    }

    private static Dictionary<string, object> ReadTree(Dictionary<string, object> p) {
      var windowId = GetStr(p, "windowId");
      var rootElementId = GetStr(p, "rootElementId");
      var maxDepth = GetInt(p, "maxDepth", 6);
      var maxElements = GetInt(p, "maxElements", 150);

      AutomationElement win;
      AutomationElement root;
      if (!string.IsNullOrEmpty(rootElementId)) {
        if (!ElementCache.ContainsKey(rootElementId)) {
          throw new HelperException("ELEMENT_STALE", "rootElementId not found: " + rootElementId);
        }
        root = ElementCache[rootElementId];
        win = !string.IsNullOrEmpty(windowId) ? ResolveWindow(windowId) : root;
      } else {
        win = ResolveWindow(windowId);
        root = win;
      }

      int budget = Math.Min(Math.Max(maxElements * 2, 200), 1200);
      var rootNode = WalkTree(root, 1, maxDepth, ref budget);
      var elements = new List<Dictionary<string, object>>();
      if (rootNode != null) elements.Add(rootNode);

      var fg = NativeMethods.GetForegroundWindow();
      return new Dictionary<string, object> {
        { "window", BuildWindowInfo(win, fg) },
        { "elements", elements }
      };
    }

    private static Dictionary<string, object> FindElements(Dictionary<string, object> p) {
      var windowId = GetStr(p, "windowId");
      var nameQuery = GetStr(p, "name");
      var roleQuery = GetStr(p, "role");
      var maxResults = GetInt(p, "maxResults", 25);

      var win = ResolveWindow(windowId);
      var winId = WindowIdFor(win);
      var matches = new List<Dictionary<string, object>>();
      var truncated = false;
      var queue = new Queue<AutomationElement>();
      queue.Enqueue(win);
      int visited = 0;
      var walker = TreeWalker.ControlViewWalker;

      while (queue.Count > 0 && visited < 1500) {
        var cur = queue.Dequeue();
        visited++;
        try {
          var role = MapRole(cur.Current.ControlType);
          var name = cur.Current.Name ?? "";
          bool roleOk = string.IsNullOrEmpty(roleQuery) || role == roleQuery;
          bool nameOk = string.IsNullOrEmpty(nameQuery) || name.IndexOf(nameQuery, StringComparison.OrdinalIgnoreCase) >= 0;
          if (roleOk && nameOk) {
            if (matches.Count >= maxResults) {
              truncated = true;
              break;
            }
            matches.Add(SerializeElement(cur, true));
          }
          var child = walker.GetFirstChild(cur);
          while (child != null) {
            queue.Enqueue(child);
            child = walker.GetNextSibling(child);
          }
        } catch { }
      }

      return new Dictionary<string, object> {
        { "windowId", winId },
        { "matches", matches },
        { "truncated", truncated }
      };
    }

    private static Dictionary<string, object> ReadElement(string elementId) {
      if (string.IsNullOrEmpty(elementId) || !ElementCache.ContainsKey(elementId)) {
        return null;
      }
      try {
        var el = ElementCache[elementId];
        return SerializeElement(el, false, elementId);
      } catch (ElementNotAvailableException) {
        ElementCache.Remove(elementId);
        return null;
      }
    }

    private static Dictionary<string, object> Act(Dictionary<string, object> p) {
      var elementId = GetStr(p, "elementId");
      var action = GetStr(p, "action");
      if (string.IsNullOrEmpty(elementId) || !ElementCache.ContainsKey(elementId)) {
        throw new HelperException("ELEMENT_STALE", "Element not found: " + elementId);
      }
      var el = ElementCache[elementId];
      object patObj;

      switch (action) {
        case "press":
          if (el.TryGetCurrentPattern(InvokePattern.Pattern, out patObj)) {
            ((InvokePattern)patObj).Invoke();
            return new Dictionary<string, object> { { "usedCursor", false } };
          }
          throw new HelperException("ACTION_NOT_SUPPORTED", "InvokePattern is not supported.");
        case "set_value":
          if (el.TryGetCurrentPattern(ValuePattern.Pattern, out patObj)) {
            var newValue = GetStr(p, "value", "");
            ((ValuePattern)patObj).SetValue(newValue);
            PlaceCaretAt(el, newValue, newValue.Length);
            return new Dictionary<string, object> { { "usedCursor", false } };
          }
          throw new HelperException("ACTION_NOT_SUPPORTED", "ValuePattern is not supported.");
        case "select":
          if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj)) {
            ((SelectionItemPattern)patObj).Select();
            return new Dictionary<string, object> { { "usedCursor", false } };
          }
          throw new HelperException("ACTION_NOT_SUPPORTED", "SelectionItemPattern is not supported.");
        case "expand":
          if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out patObj)) {
            ((ExpandCollapsePattern)patObj).Expand();
            return new Dictionary<string, object> { { "usedCursor", false } };
          }
          throw new HelperException("ACTION_NOT_SUPPORTED", "ExpandCollapsePattern is not supported.");
        case "collapse":
          if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out patObj)) {
            ((ExpandCollapsePattern)patObj).Collapse();
            return new Dictionary<string, object> { { "usedCursor", false } };
          }
          throw new HelperException("ACTION_NOT_SUPPORTED", "ExpandCollapsePattern is not supported.");
        case "toggle":
          if (el.TryGetCurrentPattern(TogglePattern.Pattern, out patObj)) {
            ((TogglePattern)patObj).Toggle();
            return new Dictionary<string, object> { { "usedCursor", false } };
          }
          throw new HelperException("ACTION_NOT_SUPPORTED", "TogglePattern is not supported.");
        case "scroll": {
          var dir = GetStr(p, "direction", "down");
          var amount = GetInt(p, "amount", 3);
          if (el.TryGetCurrentPattern(ScrollPattern.Pattern, out patObj)) {
            var sp = (ScrollPattern)patObj;
            for (int i = 0; i < amount; i++) {
              if (dir == "up") sp.ScrollVertical(ScrollAmount.SmallDecrement);
              else if (dir == "down") sp.ScrollVertical(ScrollAmount.SmallIncrement);
              else if (dir == "left") sp.ScrollHorizontal(ScrollAmount.SmallDecrement);
              else if (dir == "right") sp.ScrollHorizontal(ScrollAmount.SmallIncrement);
            }
            return new Dictionary<string, object> { { "usedCursor", false } };
          }
          if (el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out patObj)) {
            ((ScrollItemPattern)patObj).ScrollIntoView();
            return new Dictionary<string, object> { { "usedCursor", false } };
          }
          throw new HelperException("ACTION_NOT_SUPPORTED", "ScrollPattern is not supported.");
        }
        case "focus":
          el.SetFocus();
          return new Dictionary<string, object> { { "usedCursor", false } };
        default:
          throw new HelperException("INVALID_INPUT", "Unknown action: " + action);
      }
    }

    private static void TypeUnicodeText(string text) {
      if (string.IsNullOrEmpty(text)) return;
      var inputs = new List<NativeMethods.INPUT>(text.Length * 2);
      foreach (char ch in text) {
        var down = new NativeMethods.INPUT {
          type = NativeMethods.INPUT_KEYBOARD,
          U = new NativeMethods.InputUnion {
            ki = new NativeMethods.KEYBDINPUT {
              wVk = 0,
              wScan = ch,
              dwFlags = NativeMethods.KEYEVENTF_UNICODE
            }
          }
        };
        var up = new NativeMethods.INPUT {
          type = NativeMethods.INPUT_KEYBOARD,
          U = new NativeMethods.InputUnion {
            ki = new NativeMethods.KEYBDINPUT {
              wVk = 0,
              wScan = ch,
              dwFlags = NativeMethods.KEYEVENTF_UNICODE | NativeMethods.KEYEVENTF_KEYUP
            }
          }
        };
        inputs.Add(down);
        inputs.Add(up);
      }
      var arr = inputs.ToArray();
      NativeMethods.SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(NativeMethods.INPUT)));
    }

    private static ushort MapVirtualKey(string key) {
      var k = key.Trim().ToLowerInvariant();
      switch (k) {
        case "ctrl": case "control": return 0x11;
        case "alt": case "option": return 0x12;
        case "shift": return 0x10;
        case "meta": case "win": case "cmd": case "command": case "super": return 0x5B;
        case "enter": case "return": return 0x0D;
        case "tab": return 0x09;
        case "esc": case "escape": return 0x1B;
        case "backspace": return 0x08;
        case "delete": case "del": return 0x2E;
        case "space": return 0x20;
        case "up": case "arrowup": return 0x26;
        case "down": case "arrowdown": return 0x28;
        case "left": case "arrowleft": return 0x25;
        case "right": case "arrowright": return 0x27;
        case "home": return 0x24;
        case "end": return 0x23;
        case "pageup": return 0x21;
        case "pagedown": return 0x22;
        case "f1": return 0x70; case "f2": return 0x71; case "f3": return 0x72; case "f4": return 0x73;
        case "f5": return 0x74; case "f6": return 0x75; case "f7": return 0x76; case "f8": return 0x77;
        case "f9": return 0x78; case "f10": return 0x79; case "f11": return 0x7A; case "f12": return 0x7B;
      }
      if (k.Length == 1) {
        char c = char.ToUpperInvariant(k[0]);
        if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
      }
      throw new HelperException("INVALID_INPUT", "Unsupported key name: " + key);
    }

    private static List<ushort> ValidatePressKeys(Dictionary<string, object> p) {
      var rawKeys = p.ContainsKey("keys") ? p["keys"] as System.Collections.IEnumerable : null;
      if (rawKeys == null) throw new HelperException("INVALID_INPUT", "keys array is required.");
      var vks = new List<ushort>();
      foreach (var item in rawKeys) {
        vks.Add(MapVirtualKey(Convert.ToString(item)));
      }
      if (vks.Count == 0) throw new HelperException("INVALID_INPUT", "keys array cannot be empty.");
      return vks;
    }

    private static void PressKeys(Dictionary<string, object> p) {
      var vks = ValidatePressKeys(p);
      var inputs = new List<NativeMethods.INPUT>(vks.Count * 2);
      for (int i = 0; i < vks.Count; i++) {
        inputs.Add(new NativeMethods.INPUT {
          type = NativeMethods.INPUT_KEYBOARD,
          U = new NativeMethods.InputUnion { ki = new NativeMethods.KEYBDINPUT { wVk = vks[i] } }
        });
      }
      for (int i = vks.Count - 1; i >= 0; i--) {
        inputs.Add(new NativeMethods.INPUT {
          type = NativeMethods.INPUT_KEYBOARD,
          U = new NativeMethods.InputUnion {
            ki = new NativeMethods.KEYBDINPUT { wVk = vks[i], dwFlags = NativeMethods.KEYEVENTF_KEYUP }
          }
        });
      }
      var arr = inputs.ToArray();
      NativeMethods.SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(NativeMethods.INPUT)));
    }

    private static Dictionary<string, object> OpenTarget(Dictionary<string, object> p) {
      var target = GetStr(p, "target", "");
      var psi = new ProcessStartInfo {
        FileName = target,
        UseShellExecute = true
      };
      if (p.ContainsKey("args") && p["args"] is System.Collections.IEnumerable) {
        var argList = (System.Collections.IEnumerable)p["args"];
        var parts = new List<string>();
        foreach (var a in argList) {
          var s = Convert.ToString(a) ?? "";
          parts.Add(s.Contains(" ") ? "\"" + s.Replace("\"", "\\\"") + "\"" : s);
        }
        if (parts.Count > 0) psi.Arguments = string.Join(" ", parts);
      }
      var result = new Dictionary<string, object> {
        { "target", target },
        { "launched", true }
      };
      Process started = Process.Start(psi);
      if (started != null) {
        try { result["launchedPid"] = started.Id; }
        catch (InvalidOperationException) { }
      }
      return result;
    }

    private static IntPtr RootHandle(AutomationElement el) {
      try {
        var hwnd = new IntPtr(el.Current.NativeWindowHandle);
        if (hwnd != IntPtr.Zero) {
          var root = NativeMethods.GetAncestor(hwnd, NativeMethods.GA_ROOT);
          return root != IntPtr.Zero ? root : hwnd;
        }
      } catch { }
      try {
        var top = el;
        var walker = TreeWalker.ControlViewWalker;
        for (int i = 0; i < 64; i++) {
          var parent = walker.GetParent(top);
          if (parent == null || parent == AutomationElement.RootElement) break;
          top = parent;
        }
        var hwnd = new IntPtr(top.Current.NativeWindowHandle);
        if (hwnd == IntPtr.Zero) return IntPtr.Zero;
        var root = NativeMethods.GetAncestor(hwnd, NativeMethods.GA_ROOT);
        return root != IntPtr.Zero ? root : hwnd;
      } catch { }
      return IntPtr.Zero;
    }

    private static bool IsForeground(IntPtr hwnd) {
      if (hwnd == IntPtr.Zero) return false;
      var fg = NativeMethods.GetForegroundWindow();
      if (fg == IntPtr.Zero) return false;
      if (fg == hwnd) return true;
      return NativeMethods.GetAncestor(fg, NativeMethods.GA_ROOT) == hwnd;
    }

    private static bool WaitForeground(IntPtr hwnd, int timeoutMs) {
      var deadline = Environment.TickCount + timeoutMs;
      while (true) {
        if (IsForeground(hwnd)) return true;
        if (Environment.TickCount >= deadline) return false;
        Thread.Sleep(40);
      }
    }

    // Brings hwnd to the foreground and reports whether it actually got there.
    // Windows blocks SetForegroundWindow for background processes, so fall back to
    // attaching to the current foreground thread's input queue.
    private static bool BringToForeground(IntPtr hwnd) {
      if (hwnd == IntPtr.Zero) return false;
      if (NativeMethods.IsIconic(hwnd)) {
        NativeMethods.ShowWindow(hwnd, NativeMethods.SW_RESTORE);
      }
      if (IsForeground(hwnd)) return true;
      NativeMethods.SetForegroundWindow(hwnd);
      if (WaitForeground(hwnd, 300)) return true;

      var fg = NativeMethods.GetForegroundWindow();
      uint dummy;
      uint fgThread = fg != IntPtr.Zero ? NativeMethods.GetWindowThreadProcessId(fg, out dummy) : 0;
      uint thisThread = NativeMethods.GetCurrentThreadId();
      bool attached = fgThread != 0 && fgThread != thisThread && NativeMethods.AttachThreadInput(thisThread, fgThread, true);
      try {
        NativeMethods.BringWindowToTop(hwnd);
        NativeMethods.SetForegroundWindow(hwnd);
      } finally {
        if (attached) NativeMethods.AttachThreadInput(thisThread, fgThread, false);
      }
      return WaitForeground(hwnd, 500);
    }

    private static Dictionary<string, object> FocusWindow(string windowId) {
      var win = ResolveWindow(windowId);
      var hwnd = RootHandle(win);
      bool focused;
      if (hwnd != IntPtr.Zero) {
        focused = BringToForeground(hwnd);
      } else {
        win.SetFocus();
        focused = false;
        try { focused = win.Current.HasKeyboardFocus; } catch { }
      }
      return new Dictionary<string, object> {
        { "windowId", windowId },
        { "focused", focused },
        { "title", win.Current.Name ?? "" }
      };
    }

    // Keyboard input goes to whatever window is in the foreground. When the caller
    // named a target element, make sure its window is really in the foreground first,
    // otherwise refuse instead of typing into an unrelated application.
    private static void EnsureKeyboardTargetForeground(Dictionary<string, object> p) {
      var elementId = GetStr(p, "elementId");
      if (string.IsNullOrEmpty(elementId)) return;
      if (!ElementCache.ContainsKey(elementId)) {
        throw new HelperException("ELEMENT_STALE", "Element not found: " + elementId);
      }
      var el = ElementCache[elementId];
      try {
        var _ = el.Current.ProcessId;
      } catch (ElementNotAvailableException) {
        ElementCache.Remove(elementId);
        throw new HelperException("ELEMENT_STALE", "Element is no longer available: " + elementId);
      }
      var hwnd = RootHandle(el);
      if (hwnd == IntPtr.Zero) {
        throw new HelperException(
          "ACTION_FAILED",
          "Could not determine the window of element " + elementId + ", so keyboard input was not sent.",
          "Call read_tree or find_elements to get a fresh elementId.");
      }
      if (!BringToForeground(hwnd)) {
        throw new HelperException(
          "ACTION_FAILED",
          "The target element's window could not be brought to the foreground, so keyboard input was not sent.",
          "Windows blocks background processes from changing the foreground window. Use accessibility set_value when the element supports it, or ask the user to focus the window.");
      }
    }

    private static Dictionary<string, object> CaptureScreenshot(Dictionary<string, object> p) {
      var target = GetStr(p, "target", "full");
      var windowId = GetStr(p, "windowId");
      Rectangle bounds;

      if (target == "window") {
        var win = ResolveWindow(windowId);
        var r = win.Current.BoundingRectangle;
        if (r.IsEmpty || r.Width <= 0 || r.Height <= 0) {
          throw new HelperException("ACTION_FAILED", "Target window has empty bounds (it may be minimized).");
        }
        bounds = new Rectangle((int)Math.Round(r.X), (int)Math.Round(r.Y), (int)Math.Round(r.Width), (int)Math.Round(r.Height));
      } else if (target == "region" && p.ContainsKey("region") && p["region"] is Dictionary<string, object>) {
        var reg = (Dictionary<string, object>)p["region"];
        bounds = new Rectangle(GetInt(reg, "x"), GetInt(reg, "y"), GetInt(reg, "width", 1), GetInt(reg, "height", 1));
      } else {
        bounds = SystemInformation.VirtualScreen;
      }

      using (var bmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb))
      using (var g = Graphics.FromImage(bmp))
      using (var ms = new MemoryStream()) {
        g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bounds.Size, CopyPixelOperation.SourceCopy);
        bmp.Save(ms, ImageFormat.Png);
        var shotId = "win-shot-" + (_nextScreenshotSeq++);
        var meta = new Dictionary<string, object> {
          { "screenshotId", shotId },
          { "target", target },
          { "width", bounds.Width },
          { "height", bounds.Height },
          { "originX", bounds.Left },
          { "originY", bounds.Top },
          { "scaleFactor", 1 },
          { "capturedAt", DateTime.UtcNow.ToString("o") }
        };
        if (!string.IsNullOrEmpty(windowId)) meta["windowId"] = windowId;
        return new Dictionary<string, object> {
          { "metadata", meta },
          { "mimeType", "image/png" },
          { "base64Png", Convert.ToBase64String(ms.ToArray()) }
        };
      }
    }

    private static void SendMouseFlags(uint flags, uint mouseData = 0) {
      var arr = new[] {
        new NativeMethods.INPUT {
          type = NativeMethods.INPUT_MOUSE,
          U = new NativeMethods.InputUnion {
            mi = new NativeMethods.MOUSEINPUT { dwFlags = flags, mouseData = mouseData }
          }
        }
      };
      NativeMethods.SendInput(1, arr, Marshal.SizeOf(typeof(NativeMethods.INPUT)));
    }

    private static void PerformPointer(Dictionary<string, object> p) {
      var action = GetStr(p, "action", "click");
      var x = GetInt(p, "screenX");
      var y = GetInt(p, "screenY");
      NativeMethods.SetCursorPos(x, y);
      Thread.Sleep(15);

      switch (action) {
        case "move":
          break;
        case "click":
          SendMouseFlags(NativeMethods.MOUSEEVENTF_LEFTDOWN);
          SendMouseFlags(NativeMethods.MOUSEEVENTF_LEFTUP);
          break;
        case "double_click":
          SendMouseFlags(NativeMethods.MOUSEEVENTF_LEFTDOWN);
          SendMouseFlags(NativeMethods.MOUSEEVENTF_LEFTUP);
          Thread.Sleep(40);
          SendMouseFlags(NativeMethods.MOUSEEVENTF_LEFTDOWN);
          SendMouseFlags(NativeMethods.MOUSEEVENTF_LEFTUP);
          break;
        case "right_click":
          SendMouseFlags(NativeMethods.MOUSEEVENTF_RIGHTDOWN);
          SendMouseFlags(NativeMethods.MOUSEEVENTF_RIGHTUP);
          break;
        case "drag": {
          var tx = GetInt(p, "toScreenX", x);
          var ty = GetInt(p, "toScreenY", y);
          SendMouseFlags(NativeMethods.MOUSEEVENTF_LEFTDOWN);
          Thread.Sleep(30);
          NativeMethods.SetCursorPos(tx, ty);
          Thread.Sleep(30);
          SendMouseFlags(NativeMethods.MOUSEEVENTF_LEFTUP);
          break;
        }
        case "scroll": {
          var dir = GetStr(p, "direction", "down");
          var amount = GetInt(p, "amount", 3);
          int delta = 120 * amount;
          if (dir == "up") SendMouseFlags(NativeMethods.MOUSEEVENTF_WHEEL, unchecked((uint)delta));
          else if (dir == "down") SendMouseFlags(NativeMethods.MOUSEEVENTF_WHEEL, unchecked((uint)(-delta)));
          else if (dir == "right") SendMouseFlags(NativeMethods.MOUSEEVENTF_HWHEEL, unchecked((uint)delta));
          else if (dir == "left") SendMouseFlags(NativeMethods.MOUSEEVENTF_HWHEEL, unchecked((uint)(-delta)));
          break;
        }
        default:
          throw new HelperException("INVALID_INPUT", "Unknown pointer action: " + action);
      }
    }

    private static Dictionary<string, object> GetStatus() {
      return new Dictionary<string, object> {
        { "backendReady", true },
        { "permissions", new Dictionary<string, object> {
            { "accessibility", new Dictionary<string, object> {
                { "granted", true },
                { "required", true },
                { "note", "Windows UI Automation is available for standard-privilege applications." }
              }
            }
          }
        },
        { "elevationNote", "Apps running as Administrator cannot be controlled by a standard-privilege process due to Windows UIPI." }
      };
    }
  }
}
