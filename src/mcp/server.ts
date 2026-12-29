import { McpServer } from "@modelcontextprotocol/server";
import type { DesktopEngine } from "../engine/desktop-engine.js";
import {
  actInputSchema,
  findElementsInputSchema,
  focusWindowInputSchema,
  listWindowsInputSchema,
  openInputSchema,
  pointerInputSchema,
  pressKeysInputSchema,
  readElementInputSchema,
  readTreeInputSchema,
  screenshotInputSchema,
  statusInputSchema,
  typeTextInputSchema,
  waitForInputSchema,
} from "../model/schemas.js";
import type { ScreenshotResult, ToolResponse } from "../model/types.js";

export interface CreateMcpServerOptions {
  name?: string;
  version?: string;
}

function formatJsonResult<T>(response: ToolResponse<T>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(response, null, 2) }],
    isError: !response.ok,
  };
}

function formatScreenshotResult(response: ToolResponse<ScreenshotResult>) {
  if (!response.ok) {
    return formatJsonResult(response);
  }
  return {
    content: [
      {
        type: "image" as const,
        data: response.data.base64Png,
        mimeType: response.data.mimeType,
      },
      {
        type: "text" as const,
        text: JSON.stringify({ ok: true, data: response.data.metadata }, null, 2),
      },
    ],
    isError: false,
  };
}

export function createDesktopMcpServer(
  engine: DesktopEngine,
  options: CreateMcpServerOptions = {},
): McpServer {
  const server = new McpServer(
    {
      name: options.name ?? "desktop-control-mcp",
      version: options.version ?? "0.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.registerTool(
    "list_windows",
    {
      title: "List Windows",
      description:
        "List running applications and desktop windows with appName, title, windowId, focus, and minimized state.",
      inputSchema: listWindowsInputSchema,
    },
    async (args) => formatJsonResult(await engine.listWindows(args)),
  );

  server.registerTool(
    "read_tree",
    {
      title: "Read Accessibility Tree",
      description:
        "Read the OS-neutral accessibility tree of a window (or focused window). Prefer this over screenshot. Returns elementIds, roles, states, bounds, supportedActions, and recommends vision fallback when AX info is sparse.",
      inputSchema: readTreeInputSchema,
    },
    async (args) => formatJsonResult(await engine.readTree(args)),
  );

  server.registerTool(
    "find_elements",
    {
      title: "Find Accessibility Elements",
      description:
        "Search elements in a window by partial name (case-insensitive) and/or OS-neutral role.",
      inputSchema: findElementsInputSchema,
    },
    async (args) => formatJsonResult(await engine.findElements(args)),
  );

  server.registerTool(
    "read_element",
    {
      title: "Read Single Element",
      description:
        "Read current details (name, role, value, states, bounds, supportedActions) of an element by elementId.",
      inputSchema: readElementInputSchema,
    },
    async (args) => formatJsonResult(await engine.readElement(args)),
  );

  server.registerTool(
    "act",
    {
      title: "Perform Accessibility Action",
      description:
        "Perform an accessibility action (press, set_value, select, expand, collapse, toggle, scroll, focus) on an elementId without moving the user's cursor when supported by the OS. Returns before/after state diff.",
      inputSchema: actInputSchema,
    },
    async (args) => formatJsonResult(await engine.act(args)),
  );

  server.registerTool(
    "type_text",
    {
      title: "Type Text",
      description:
        "Enter Unicode text (including Korean/IME). When elementId is provided and preferSetValue is true, uses accessibility set_value if supported; otherwise focuses and sends Unicode keyboard input.",
      inputSchema: typeTextInputSchema,
    },
    async (args) => formatJsonResult(await engine.typeText(args)),
  );

  server.registerTool(
    "press_keys",
    {
      title: "Press Keys",
      description:
        'Send a key combination or special key (e.g. ["Ctrl", "C"], ["Enter"], ["Tab"], ["Escape"], ["Alt", "F4"], ["Meta", "L"]). Pass elementId to target a specific element: on Windows its window is brought to the foreground first, and the keys are not sent (ACTION_FAILED) if that fails.',
      inputSchema: pressKeysInputSchema,
    },
    async (args) => formatJsonResult(await engine.pressKeys(args)),
  );

  server.registerTool(
    "open",
    {
      title: "Open App, URL, or File",
      description: "Launch an application or open a URL or file path using the OS default handler.",
      inputSchema: openInputSchema,
    },
    async (args) => formatJsonResult(await engine.open(args)),
  );

  server.registerTool(
    "focus_window",
    {
      title: "Focus Window",
      description: "Bring the specified windowId to the foreground.",
      inputSchema: focusWindowInputSchema,
    },
    async (args) => formatJsonResult(await engine.focusWindow(args)),
  );

  server.registerTool(
    "wait_for",
    {
      title: "Wait For Condition",
      description:
        "Wait up to timeoutMs for an element condition (appear, disappear, value_equals, state_includes). Returns timedOut=true with lastObserved on timeout instead of failing.",
      inputSchema: waitForInputSchema,
    },
    async (args) => formatJsonResult(await engine.waitFor(args)),
  );

  server.registerTool(
    "screenshot",
    {
      title: "Capture Screenshot (Vision Fallback)",
      description:
        "Vision fallback: capture the full screen, a window, or a region as PNG with coordinate metadata (width, height, origin, scaleFactor).",
      inputSchema: screenshotInputSchema,
    },
    async (args) => formatScreenshotResult(await engine.screenshot(args)),
  );

  server.registerTool(
    "pointer",
    {
      title: "Pointer Action (Vision Fallback)",
      description:
        "Vision fallback: coordinate-based click, double_click, right_click, drag, scroll, or move. Coordinates default to the latest screenshot coordinate space.",
      inputSchema: pointerInputSchema,
    },
    async (args) => formatJsonResult(await engine.pointer(args)),
  );

  server.registerTool(
    "status",
    {
      title: "Desktop Control Status",
      description:
        "Check OS backend readiness, accessibility/screen-recording permission status with OS settings instructions, and action log directory.",
      inputSchema: statusInputSchema,
    },
    async (args) => formatJsonResult(await engine.status(args)),
  );

  return server;
}
