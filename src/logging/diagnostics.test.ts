import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopBackend } from "../backends/types.js";
import { createDesktopEngine } from "../engine/desktop-engine.js";
import { ActionLogger, maskText, resolveLogLevel, stripImageData } from "./action-logger.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "da11y-log-"));
  tempDirs.push(dir);
  return dir;
}

async function readEntries(dir: string): Promise<Record<string, unknown>[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
  const out: Record<string, unknown>[] = [];
  for (const f of files) {
    const content = await readFile(path.join(dir, f), "utf8");
    for (const line of content.split("\n")) {
      if (line.trim()) out.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return out;
}

function textBackend(initial: string): DesktopBackend {
  let value = initial;
  return {
    name: "mock",
    platform: "linux",
    async listWindows() {
      return [];
    },
    async readTree() {
      throw new Error("unused");
    },
    async findElements() {
      return { windowId: "w", matches: [], truncated: false };
    },
    async readElement(elementId: string) {
      return {
        elementId,
        name: "Editor",
        role: "text_input",
        value,
        states: ["enabled"],
        supportedActions: ["set_value", "focus"],
      };
    },
    async act(req) {
      if (req.action === "set_value") value = req.value ?? "";
      return { usedCursor: false };
    },
    async insertText(text: string) {
      const expected = value + text;
      value = expected;
      return {
        inserted: true,
        method: "selected_text",
        position: "caret",
        expectedValue: expected,
      };
    },
    async typeText() {},
    async pressKeys() {},
    async open(target: string) {
      return { target, launched: true };
    },
    async focusWindow(windowId: string) {
      return { windowId, focused: true };
    },
    async screenshot() {
      throw new Error("unused");
    },
    async pointer() {},
    async getStatus() {
      return {
        backendReady: true,
        permissions: { accessibility: { granted: true, required: true } },
      };
    },
    async dispose() {},
  };
}

describe("masking", () => {
  it("masks text without revealing any character", () => {
    expect(maskText("hunter2")).toEqual({ length: 7, preview: "***" });
    expect(maskText("")).toEqual({ length: 0, preview: "" });
    expect(maskText("한글")).toEqual({ length: 2, preview: "***" });
  });

  it("resolves the debug level from the option or env var", () => {
    expect(resolveLogLevel("debug")).toBe("debug");
    expect(resolveLogLevel(undefined, { DESKTOP_A11Y_LOG_LEVEL: "DEBUG" })).toBe("debug");
    expect(resolveLogLevel(undefined, {})).toBe("info");
    expect(resolveLogLevel("info", { DESKTOP_A11Y_LOG_LEVEL: "debug" })).toBe("info");
  });

  it("removes image data", () => {
    expect(stripImageData({ data: { base64Png: "abcd", width: 1 } })).toEqual({
      data: { base64Png: "[image data omitted: 4 chars]", width: 1 },
    });
  });
});

describe("ActionLogger levels", () => {
  it("does not write debug args at info level and records session metadata", async () => {
    const dir = await tempDir();
    const logger = new ActionLogger({ logDir: dir, sessionId: "sess-1", version: "0.1.1" });
    await logger.log({
      timestamp: new Date().toISOString(),
      tool: "type_text",
      ok: true,
      durationMs: 1,
      text: { text: maskText("secret") },
      args: { text: "secret" },
    });
    const [entry] = await readEntries(dir);
    expect(entry?.sessionId).toBe("sess-1");
    expect(entry?.version).toBe("0.1.1");
    expect(entry?.platform).toBe(process.platform);
    expect(entry?.args).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("secret");
  });

  it("writes full args and results at debug level, excluding image data", async () => {
    const dir = await tempDir();
    const logger = new ActionLogger({ logDir: dir, logLevel: "debug" });
    await logger.log({
      timestamp: new Date().toISOString(),
      tool: "screenshot",
      ok: true,
      durationMs: 1,
      args: { target: "full" },
      result: { ok: true, data: { base64Png: "iVBORw0KGgo=" } },
    });
    const [entry] = await readEntries(dir);
    expect(entry?.args).toEqual({ target: "full" });
    expect(JSON.stringify(entry)).not.toContain("iVBORw0KGgo=");
    expect(JSON.stringify(entry)).toContain("image data omitted");
  });

  it("logs helper lifecycle events with bounded messages", async () => {
    const dir = await tempDir();
    const logger = new ActionLogger({ logDir: dir, sessionId: "sess-2" });
    await logger.logHelper({ event: "helper_stderr", message: "x".repeat(2000) });
    await logger.logHelper({ event: "helper_process_exit", exitCode: 1, expected: false });
    const entries = await readEntries(dir);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.kind).toBe("helper");
    expect(entries[0]?.sessionId).toBe("sess-2");
    expect(String(entries[0]?.message).length).toBeLessThan(520);
    expect(entries[1]?.exitCode).toBe(1);
  });
});

describe("engine logging", () => {
  it("records the input method, verification and masked text for type_text", async () => {
    const dir = await tempDir();
    const engine = createDesktopEngine({
      backend: textBackend("기존 "),
      loggerOptions: { logDir: dir },
    });
    const res = await engine.typeText({ elementId: "t1", text: "삽입 테스트 한글" });
    expect(res.ok).toBe(true);
    await engine.dispose();
    const entries = await readEntries(dir);
    const entry = entries.find((e) => e.tool === "type_text");
    expect(entry?.method).toBe("selected_text");
    expect(entry?.verification).toMatchObject({ verified: true, matched: true });
    expect(entry?.text).toEqual({ text: { length: 9, preview: "***" } });
    expect(JSON.stringify(entries)).not.toContain("삽입");
  });
});
