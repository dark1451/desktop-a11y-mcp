# Architecture & Native Bridging Rationale

## Module Boundaries

`desktop-control-mcp` enforces strict separation of concerns:

- `src/model/`: OS-neutral tool model (roles, states, actions, schemas, tree pruning, element diffing, structured errors). Zero OS or MCP dependencies.
- `src/backends/`: Pure `DesktopBackend` interface plus isolated OS backends (`windows/`, `macos/`) and a reusable NDJSON helper client (`helper-process.ts`).
- `src/vision/`: Vision fallback coordinate mapping (`VisionCoordinateStore`) between screenshot space and physical screen space (supporting negative multi-monitor coordinates and DPI scaling).
- `src/logging/`: Daily JSONL action logger under per-user app data directory with automatic 7-day retention pruning.
- `src/engine/`: Core `DesktopEngine` orchestration (validation, accessibility-first execution, before/after diffing, non-fatal `wait_for`, vision fallback hints, logging). Exported as a standalone library.
- `src/mcp/`: Thin MCP SDK v2 (`@modelcontextprotocol/server`) stdio adapter.
- `src/cli/`: `desktop-control` CLI entrypoint.

Client UX concerns (chat UI, stop hotkeys, user-activity monitoring/back-off, confirmation prompts) are intentionally excluded and belong to the MCP client.

## Native Bridging Approach per OS

Both OS backends run a **persistent native helper process** communicating over NDJSON stdio, compiled once and cached by SHA-256 hash of the source file under the per-user cache directory.

### Windows: Built-in .NET Framework C# Helper (`native/windows/DesktopControlWin.cs`)

- **Compiler**: Built-in `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe` with built-in WPF UI Automation assemblies (`UIAutomationClient.dll`, `UIAutomationTypes.dll`, `WindowsBase.dll`).
- **Why**:
  1. Available out of the box on Windows 10/11 and `windows-latest` CI runners — zero extra SDK, Rust, or MSVC toolchain required for end users.
  2. Persistent process avoids per-call PowerShell startup latency and caches live `AutomationElement` references in memory.
  3. Direct access to UI Automation patterns (`Invoke`, `Value`, `SelectionItem`, `ExpandCollapse`, `Toggle`, `Scroll`, `ScrollItem`), `SendInput` with `KEYEVENTF_UNICODE` (full Korean/Unicode support), per-monitor DPI awareness (`PER_MONITOR_AWARE_V2`), and DPI-accurate GDI screenshots.

### macOS: Native Swift Helper (`native/macos/DesktopControlMac.swift`)

- **Compiler**: Apple `/usr/bin/swiftc` linking `ApplicationServices`, `AppKit`, and `CoreGraphics`.
- **Why**:
  1. First-class access to Apple's official Accessibility (`AXUIElement`), `NSWorkspace`, and `CGEvent` APIs without third-party native addon fragility.
  2. Persistent process caches live `AXUIElement` handles in memory for low-latency `act` and `read_element` calls.
  3. Cleanly checks `AXIsProcessTrusted()` and `CGPreflightScreenCaptureAccess()` to report exact System Settings locations when permissions are missing.
