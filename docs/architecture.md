# Architecture & Native Bridging Rationale

## Module Boundaries

`desktop-a11y-mcp` enforces strict separation of concerns:

- `src/model/`: OS-neutral tool model (roles, states, actions, schemas, tree pruning, element diffing, structured errors). Zero OS or MCP dependencies.
- `src/backends/`: Pure `DesktopBackend` interface plus isolated OS backends (`windows/`, `macos/`, `linux/`) and a reusable NDJSON helper client (`helper-process.ts`) supporting both compiled helpers and interpreter scripts.
- `src/vision/`: Vision fallback coordinate mapping (`VisionCoordinateStore`) between screenshot space and physical screen space (supporting negative multi-monitor coordinates and DPI scaling).
- `src/logging/`: Daily JSONL action logger under per-user app data directory with automatic 7-day retention pruning.
- `src/engine/`: Core `DesktopEngine` orchestration (validation, accessibility-first execution, before/after diffing, non-fatal `wait_for`, vision fallback hints, logging). Exported as a standalone library.
- `src/mcp/`: Thin MCP SDK v2 (`@modelcontextprotocol/server`) stdio adapter.
- `src/cli/`: `desktop-a11y` CLI entrypoint.

Client UX concerns (chat UI, stop hotkeys, user-activity monitoring/back-off, confirmation prompts) are intentionally excluded and belong to the MCP client.

## Native Bridging Approach per OS

Both OS backends run a **persistent native helper process** communicating over NDJSON stdio, compiled once and cached by SHA-256 hash of the source file under the per-user cache directory.

### Windows: Built-in .NET Framework C# Helper (`native/windows/DesktopA11yWin.cs`)

- **Compiler**: Built-in `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe` with built-in WPF UI Automation assemblies (`UIAutomationClient.dll`, `UIAutomationTypes.dll`, `WindowsBase.dll`).
- **Why**:
  1. Available out of the box on Windows 10/11 and `windows-latest` CI runners — zero extra SDK, Rust, or MSVC toolchain required for end users.
  2. Persistent process avoids per-call PowerShell startup latency and caches live `AutomationElement` references in memory.
  3. Direct access to UI Automation patterns (`Invoke`, `Value`, `SelectionItem`, `ExpandCollapse`, `Toggle`, `Scroll`, `ScrollItem`), `SendInput` with `KEYEVENTF_UNICODE` (full Korean/Unicode support), per-monitor DPI awareness (`PER_MONITOR_AWARE_V2`), and DPI-accurate GDI screenshots.

### macOS: Native Swift Helper (`native/macos/DesktopA11yMac.swift`)

- **Compiler**: Apple `/usr/bin/swiftc` linking `ApplicationServices`, `AppKit`, and `CoreGraphics`.
- **Why**:
  1. First-class access to Apple's official Accessibility (`AXUIElement`), `NSWorkspace`, and `CGEvent` APIs without third-party native addon fragility.
  2. Persistent process caches live `AXUIElement` handles in memory for low-latency `act` and `read_element` calls.
  3. Cleanly checks `AXIsProcessTrusted()` and `CGPreflightScreenCaptureAccess()` to report exact System Settings locations when permissions are missing.

### Linux: Python 3 + PyGObject AT-SPI & X11 Helper (`native/linux/DesktopA11yLinux.py`)

- **Runtime**: System `python3` with `python3-gi`, `gir1.2-atspi-2.0`, `at-spi2-core`, and `ctypes` bindings to `libX11.so.6` and `libXtst.so.6`.
- **Why**:
  1. No C/Rust compiler required on end-user Ubuntu 24.04 / Debian 13 machines (x64 or arm64).
  2. Direct access to `gi.repository.Atspi` (`Accessible`, `Component`, `Action`, `Text`, `EditableText`, `Value`, `Selection`) and session D-Bus `org.a11y.Status`.
  3. EWMH window enumeration (`_NET_CLIENT_LIST`, `_NET_ACTIVE_WINDOW`) linked to AT-SPI frames, XTEST keyboard/pointer input, and dependency-free `XGetImage` + stdlib `zlib` PNG screenshots on X11, with explicit capability degradation reported on Wayland.
