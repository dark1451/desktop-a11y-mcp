# Changelog

All notable changes to this project will be documented in this file.

## [0.1.3] - 2026-12-29

### Added

- `find_app` tool: finds installed applications by display name (any language, case- and space-insensitive) and returns launch targets for `open`. Windows searches Start Menu and desktop shortcuts (`.lnk` and `.url`, all users and current user), the Apps folder including packaged apps, the installed programs list (Uninstall registry), and registered URL protocols. macOS searches application bundles in `/Applications`, `~/Applications`, and `/System/Applications`, plus Spotlight, and includes localized display names.
- Each `find_app` result reports `kind` (`shortcut`, `url_shortcut`, `packaged_app`, `application`, `protocol`, `installed_program`), `launchTarget`, `preferred`, and when available the shortcut target, arguments, AppUserModelID, or protocol handler. Shortcut and launcher entries are ranked before raw executables from the installed programs list; `installed_program` entries report `hasShortcut`. URL protocols whose handler is the target of a matched entry are included as related entries.

### Changed

- `open` now verifies the launch: it snapshots windows and processes, launches, and polls for up to `verifyTimeoutMs` (default 5000, 0 disables). It returns `status`: `appeared` (new window or process observed), `already_running` (a matching window was already open), `handed_off` (URL, protocol, or internet shortcut handed to a registered handler; not verified), `not_observed` (nothing new appeared), or `unverified`, plus `verified`, `newWindows`, `newProcesses`, and a `hint`. `launched: true` now only means the OS accepted the request.
- Tool descriptions tell clients to call `find_app` before `open` when the user names an app, and to prefer shortcut, packaged app, or protocol entries over raw executables.

## [0.1.2] - 2026-12-29

### Fixed

- Windows: `ValuePattern.SetValue` moves the caret to the start of the text in some controls (observed in Windows 11 Notepad), so a following `type_text` insert landed at the start. After `set_value` the caret is now placed at the end of the new value, and after an accessibility insert it is placed right after the inserted text, through `TextPattern` selection.
- macOS: after `set_value` the caret is placed at the end of the new value, and after an `AXSelectedText` insert it is placed right after the inserted text, through `AXSelectedTextRange`.

## [0.1.1] - 2026-12-29

### Fixed

- `type_text` insert mode now inserts at the caret through accessibility when the element supports it (macOS `AXSelectedText`, Windows UI Automation `ValuePattern` with the `TextPattern` selection), preserving surrounding text. Keyboard input is used only when accessibility insertion is unavailable.
- Every `type_text` on a target element re-reads the value with a short bounded retry and returns the non-fatal `VERIFY_FAILED` error (with a hint) instead of `ok: true` when the value did not change as expected.
- `diffElement` compares `bounds` numerically, so the same rectangle serialized with a different key order is no longer reported as changed.

### Added

- Action log diagnostics: session id per server process, package version, OS and platform, input method used, fallback flag, text verification result, and masked text summaries (length plus `***`).
- Opt-in debug log level (`DESKTOP_A11Y_LOG_LEVEL=debug` or `--log-level debug`) that also records full tool arguments and results, excluding image data.
- Native helper lifecycle events in the action log: compile start/end with duration and cache hit or miss, process start, exit or crash with exit code, bounded stderr lines, automatic restarts, and request timeouts.
- New error code `VERIFY_FAILED`.

## [0.1.0] - 2026-12-29

### Added

- OS-neutral accessibility tool model, schemas, tree filtering/truncation, and element diffing.
- Vision fallback coordinate mapping and sparse accessibility tree detection.
- Action JSONL logger with 7-day retention under per-user app data directory.
- Core `DesktopEngine` library API and MCP SDK v2 (`@modelcontextprotocol/server`) stdio adapter.
- `desktop-a11y` CLI entrypoint and Grok Build / Agent Plugins manifests.
- Windows UI Automation and macOS AX native backends.
