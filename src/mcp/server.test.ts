import { PassThrough } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { describe, expect, it } from "vitest";
import type { DesktopBackend } from "../backends/types.js";
import { createDesktopEngine } from "../engine/desktop-engine.js";
import { createDesktopMcpServer } from "./server.js";

function createMinimalBackend(): DesktopBackend {
  return {
    name: "test-mock",
    platform: "darwin",
    async listWindows() {
      return [
        {
          windowId: "w-1",
          appName: "TextEdit",
          pid: 42,
          title: "Notes.txt",
          isFocused: true,
          isMinimized: false,
        },
      ];
    },
    async readTree() {
      return {
        window: {
          windowId: "w-1",
          appName: "TextEdit",
          pid: 42,
          title: "Notes.txt",
          isFocused: true,
          isMinimized: false,
        },
        elements: [],
      };
    },
    async findElements() {
      return { windowId: "w-1", matches: [], truncated: false };
    },
    async readElement() {
      return null;
    },
    async act() {
      return { usedCursor: false };
    },
    async typeText() {},
    async pressKeys() {},
    async open(target) {
      return { target, launched: true };
    },
    async focusWindow(windowId) {
      return { windowId, focused: true };
    },
    async screenshot() {
      return {
        metadata: {
          screenshotId: "s-1",
          target: "full",
          width: 100,
          height: 100,
          originX: 0,
          originY: 0,
          scaleFactor: 1,
          capturedAt: new Date().toISOString(),
        },
        mimeType: "image/png",
        base64Png: "iVBORw0KGgo=",
      };
    },
    async pointer() {},
    async getStatus() {
      return {
        backendReady: true,
        permissions: {
          accessibility: {
            granted: false,
            required: true,
            settingsLocation: "System Settings > Privacy & Security > Accessibility",
          },
          screenRecording: {
            granted: false,
            required: false,
            settingsLocation:
              "System Settings > Privacy & Security > Screen & System Audio Recording",
          },
        },
      };
    },
    async dispose() {},
  };
}

function createJsonRpcHarness() {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const responses = new Map<number, (msg: Record<string, unknown>) => void>();
  let buf = "";

  serverToClient.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg.id === "number") {
        const resolver = responses.get(msg.id);
        if (resolver) {
          responses.delete(msg.id);
          resolver(msg);
        }
      }
    }
  });

  let nextId = 1;
  const request = (method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      responses.set(id, resolve);
      clientToServer.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const notify = (method: string, params?: Record<string, unknown>) => {
    clientToServer.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };

  return { clientToServer, serverToClient, request, notify };
}

describe("createDesktopMcpServer over stdio", () => {
  it("lists all 13 tools, handles screenshot image content, and returns non-fatal errors", async () => {
    const engine = createDesktopEngine({ backend: createMinimalBackend() });
    const server = createDesktopMcpServer(engine, { version: "0.1.0" });
    const harness = createJsonRpcHarness();
    const transport = new StdioServerTransport(harness.clientToServer, harness.serverToClient);
    await server.connect(transport);

    const init = await harness.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    expect(init.result).toBeDefined();
    harness.notify("notifications/initialized");

    const list = await harness.request("tools/list");
    const tools = ((list.result as { tools: { name: string }[] }).tools ?? []).map((t) => t.name);
    expect(tools).toHaveLength(13);
    expect(tools).toContain("list_windows");
    expect(tools).toContain("read_tree");
    expect(tools).toContain("act");
    expect(tools).toContain("screenshot");
    expect(tools).toContain("pointer");
    expect(tools).toContain("status");

    const shotCall = await harness.request("tools/call", {
      name: "screenshot",
      arguments: { target: "full" },
    });
    const shotResult = shotCall.result as {
      content: { type: string; mimeType?: string; data?: string; text?: string }[];
      isError?: boolean;
    };
    expect(shotResult.isError).toBe(false);
    expect(shotResult.content[0]?.type).toBe("image");
    expect(shotResult.content[0]?.mimeType).toBe("image/png");

    const statusCall = await harness.request("tools/call", {
      name: "status",
      arguments: {},
    });
    const statusResult = statusCall.result as {
      content: { type: string; text?: string }[];
      isError?: boolean;
    };
    expect(statusResult.isError).toBe(false);
    const parsedStatus = JSON.parse(statusResult.content[0]?.text ?? "{}");
    expect(parsedStatus.data.permissions.accessibility.settingsLocation).toContain("Accessibility");

    await server.close();
    await engine.dispose();
  });
});
