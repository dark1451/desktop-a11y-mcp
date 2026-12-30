# desktop-a11y-mcp

Accessibility-first desktop control engine and local stdio MCP server for **Windows** (UI Automation), **macOS** (Accessibility / AX API), and **Linux** (AT-SPI + X11).

## Design Principles

- **Accessibility-first**: Reads OS-neutral accessibility trees and invokes native accessibility actions without moving the user's cursor whenever the OS supports it.
- **Vision fallback**: Screenshots and coordinate-based pointer actions (including scroll) are used only when accessibility information is sparse or unavailable.
- **Strict separation of concerns**: This package focuses solely on reading and operating the desktop through tools. Client UX concerns (chat UI, stop hotkeys, confirmation prompts, user-activity monitoring) belong in the MCP client.
- **Non-fatal structured errors**: Invalid or unsupported actions return structured reason codes, hints, supported actions, and fallback availability so the AI can re-plan cleanly.

## Requirements

- **Node.js** `>= 24.11.0`
- **Windows 10/11** (built-in .NET Framework `csc.exe` + UI Automation), **macOS** (Apple `swiftc` + Accessibility/AX API), or **Linux** (Ubuntu 24.04 / Debian 13, x64/arm64, Python 3 + PyGObject + AT-SPI + X11)

## Installation & MCP Client Configuration

### Using `npx` (recommended)

Add to your MCP client configuration (e.g. Grok Build `mcp.json`):

```json
{
  "mcpServers": {
    "desktop-a11y": {
      "command": "npx",
      "args": ["-y", "desktop-a11y-mcp"]
    }
  }
}
```

### Global install

```bash
npm install -g desktop-a11y-mcp
```

Then register `desktop-a11y` as a stdio MCP server.

### Programmatic Engine Library

```ts
import { createDesktopEngine } from "desktop-a11y-mcp";

const engine = createDesktopEngine();
const windows = await engine.listWindows();
await engine.dispose();
```

## Permissions & Known Limitations

### macOS

1. **Accessibility** (required for reading trees, actions, and keyboard/pointer input):
   - Open **System Settings > Privacy & Security > Accessibility** and enable the app/terminal running `desktop-a11y` (or the Node binary).
2. **Screen Recording** (required for `screenshot` vision fallback):
   - Open **System Settings > Privacy & Security > Screen & System Audio Recording** and enable the same app/terminal.
3. Run the `status` tool to verify current permission status and see the exact settings path.

### Linux (X11 first; Wayland partial)

1. **System packages** (Debian 13 / Ubuntu 24.04):

   ```bash
   sudo apt install python3 python3-gi gir1.2-atspi-2.0 at-spi2-core libx11-6 libxtst6
   ```

   (Screenshots use X11 `XGetImage` + Python stdlib PNG encoding, so no extra image library is required. `libglib2.0-bin` provides `gio launch` for `.desktop` entries.)
2. **AT-SPI accessibility**:
   - Enable desktop accessibility if `status` reports `org.a11y.Status IsEnabled` is `false`:

     ```bash
     gsettings set org.gnome.desktop.interface toolkit-accessibility true
     ```

3. **X11 vs Wayland**:
   - **X11**: Full support for AT-SPI trees/actions/text, EWMH window listing & focus, XTEST keyboard/pointer input, X11 screenshots, and `.desktop` app discovery/launch.
   - **Wayland**: AT-SPI tree/actions/text and `.desktop` app discovery work, while X11 window management, XTEST keyboard/pointer input, and X11 screenshots degrade (reported in `status` under `capabilities`).

### Windows

- Applications running with **Administrator (elevated) privileges** cannot be controlled by a standard-privilege `desktop-a11y` process due to Windows UIPI (User Interface Privilege Isolation). When this occurs, tools return `ELEVATED_TARGET` with an explanation.

## Tools

| Tool            | Purpose                                                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `list_windows`  | List running apps and windows                                                                                                          |
| `read_tree`     | Read OS-neutral accessibility tree with depth/role/visibility filters and truncation hints                                             |
| `find_elements` | Search elements by partial name and/or role                                                                                            |
| `read_element`  | Read current details of one element by `elementId`                                                                                     |
| `act`           | Invoke accessibility action (`press`, `set_value`, `select`, `expand`, `collapse`, `toggle`, `scroll`, `focus`) with before/after diff |
| `type_text`     | Enter Unicode text (including Korean/IME); prefers `set_value` when supported                                                          |
| `press_keys`    | Send key combinations and special keys                                                                                                 |
| `find_app`      | Find installed apps by display name and return launch targets (shortcuts, packaged apps, bundles, URL protocols, installed programs)   |
| `open`          | Launch an app or open a URL or file path, then report whether a new window or process appeared                                         |
| `focus_window`  | Bring a window to the foreground                                                                                                       |
| `wait_for`      | Wait for element appearance, disappearance, value, or state with non-fatal timeout                                                     |
| `screenshot`    | Vision fallback: capture full screen, window, or region as PNG with coordinate metadata                                                |
| `pointer`       | Vision fallback: coordinate-based `click`, `double_click`, `right_click`, `drag`, `scroll`, `move`                                     |
| `status`        | Check backend readiness, OS permissions, and action log directory                                                                      |

## Action Logs

Every tool call is logged as JSONL under the per-user app data directory and automatically pruned after **7 days**. Logging never throws and never breaks tool execution.

- Windows: `%LOCALAPPDATA%\desktop-a11y-mcp\logs`
- macOS: `~/Library/Application Support/desktop-a11y-mcp/logs`
- Linux: `${XDG_DATA_HOME:-~/.local/share}/desktop-a11y-mcp/logs`

Files are named `actions-YYYY-MM-DD.jsonl` (UTC date).

### Fields

Every entry includes `timestamp`, `kind` (`tool` or `helper`), `sessionId` (one id per server process, so entries from one run can be grouped), `version` (package version), `platform` and `os`.

Tool entries (`kind: "tool"`) also include:

- `tool`, `target`, `ok`, `durationMs`, and on failure `errorCode` / `errorMessage`; `screenshotId` for screenshots.
- `method`: the input method actually used, for example `set_value`, `selected_text`, `accessibility` or `keyboard`.
- `fallback`: `true` when the preferred accessibility method was unavailable and another method was used.
- `verification` (text tools): `verified`, `matched`, `expectedLength`, `actualLength`.
- `text`: for text arguments (`type_text` text, `act` `set_value` value), the character `length` and a masked `preview` (`***`).

Helper entries (`kind: "helper"`) record native helper lifecycle events in `event`: `helper_compile_start`, `helper_compile_end` (with `durationMs`, `cacheHit`, `ok`), `helper_process_start` (with `pid`), `helper_process_exit` (with `exitCode`, `signal`, and `expected` for shutdown), `helper_process_error`, `helper_stderr` (one line, bounded length), `helper_restart`, and `helper_timeout` (with `method` and `timeoutMs`).

### Privacy

By default, typed or set text is **not** logged raw, because a value could be a password: only its length and a fully masked preview are recorded, and tool arguments and results are not written.

### Debug level

Set `DESKTOP_A11Y_LOG_LEVEL=debug` or start the server with `--log-level debug` to also record full tool `args` and `result` in each tool entry. Image data (for example screenshot `base64Png`) is always omitted. The CLI flag overrides the environment variable. Use debug logs only while diagnosing, because they contain the text that was typed or set.

## License

MIT
