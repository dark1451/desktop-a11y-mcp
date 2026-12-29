# desktop-control-mcp

Accessibility-first desktop control engine and local stdio MCP server for **Windows** (UI Automation) and **macOS** (Accessibility / AX API).

## Design Principles

- **Accessibility-first**: Reads OS-neutral accessibility trees and invokes native accessibility actions without moving the user's cursor whenever the OS supports it.
- **Vision fallback**: Screenshots and coordinate-based pointer actions (including scroll) are used only when accessibility information is sparse or unavailable.
- **Strict separation of concerns**: This package focuses solely on reading and operating the desktop through tools. Client UX concerns (chat UI, stop hotkeys, confirmation prompts, user-activity monitoring) belong in the MCP client.
- **Non-fatal structured errors**: Invalid or unsupported actions return structured reason codes, hints, supported actions, and fallback availability so the AI can re-plan cleanly.

## Requirements

- **Node.js** `>= 24.11.0`
- **Windows 10/11** (uses built-in .NET Framework `csc.exe` and Windows UI Automation) or **macOS** (uses Apple `swiftc` and Accessibility/AX API)

## Installation & MCP Client Configuration

### Using `npx` (recommended)

Add to your MCP client configuration (e.g. Grok Build `mcp.json`):

```json
{
  "mcpServers": {
    "desktop-control": {
      "command": "npx",
      "args": ["-y", "desktop-control-mcp"]
    }
  }
}
```

### Global install

```bash
npm install -g desktop-control-mcp
```

Then register `desktop-control` as a stdio MCP server.

### Programmatic Engine Library

```ts
import { createDesktopEngine } from "desktop-control-mcp";

const engine = createDesktopEngine();
const windows = await engine.listWindows();
await engine.dispose();
```

## Permissions & Known Limitations

### macOS

1. **Accessibility** (required for reading trees, actions, and keyboard/pointer input):
   - Open **System Settings > Privacy & Security > Accessibility** and enable the app/terminal running `desktop-control` (or the Node binary).
2. **Screen Recording** (required for `screenshot` vision fallback):
   - Open **System Settings > Privacy & Security > Screen & System Audio Recording** and enable the same app/terminal.
3. Run the `status` tool to verify current permission status and see the exact settings path.

### Windows

- Applications running with **Administrator (elevated) privileges** cannot be controlled by a standard-privilege `desktop-control` process due to Windows UIPI (User Interface Privilege Isolation). When this occurs, tools return `ELEVATED_TARGET` with an explanation.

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
| `open`          | Launch an app or open a URL or file path                                                                                               |
| `focus_window`  | Bring a window to the foreground                                                                                                       |
| `wait_for`      | Wait for element appearance, disappearance, value, or state with non-fatal timeout                                                     |
| `screenshot`    | Vision fallback: capture full screen, window, or region as PNG with coordinate metadata                                                |
| `pointer`       | Vision fallback: coordinate-based `click`, `double_click`, `right_click`, `drag`, `scroll`, `move`                                     |
| `status`        | Check backend readiness, OS permissions, and action log directory                                                                      |

## Action Logs

Every tool call is logged as JSONL under the per-user app data directory and automatically pruned after **7 days**:

- Windows: `%LOCALAPPDATA%\desktop-control-mcp\logs`
- macOS: `~/Library/Application Support/desktop-control-mcp/logs`

## License

MIT
