import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BackendActRequest,
  BackendActResponse,
  BackendFindRequest,
  BackendPointerRequest,
  BackendScreenshotRequest,
  BackendStatusInfo,
  BackendTreeRequest,
  BackendTreeResponse,
  DesktopBackend,
} from "../backends/types.js";
import { createFailure, DesktopToolError } from "../model/errors.js";
import type { ElementSummary, WindowInfo } from "../model/types.js";
import { createDesktopEngine } from "./desktop-engine.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function createMockBackend() {
  const elements = new Map<string, ElementSummary>([
    [
      "btn-save",
      {
        elementId: "btn-save",
        name: "Save",
        role: "button",
        states: ["enabled"],
        supportedActions: ["press", "focus"],
      },
    ],
    [
      "txt-note",
      {
        elementId: "txt-note",
        name: "Editor",
        role: "text_input",
        value: "",
        states: ["enabled"],
        supportedActions: ["set_value", "focus"],
      },
    ],
    [
      "btn-disabled",
      {
        elementId: "btn-disabled",
        name: "Delete",
        role: "button",
        states: ["disabled"],
        supportedActions: ["press"],
      },
    ],
  ]);

  const win: WindowInfo = {
    windowId: "win-1",
    appName: "Notepad",
    pid: 1001,
    title: "Untitled - Notepad",
    isFocused: true,
    isMinimized: false,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
  };

  const pointerCalls: BackendPointerRequest[] = [];
  const typedTexts: string[] = [];
  const pressedKeys: string[][] = [];
  let waitPollCount = 0;

  const backend: DesktopBackend = {
    name: "mock",
    platform: "win32",
    async listWindows(includeMinimized) {
      return includeMinimized ? [win] : [win];
    },
    async readTree(_req: BackendTreeRequest): Promise<BackendTreeResponse> {
      return {
        window: win,
        elements: [
          {
            elementId: "win-1",
            name: win.title,
            role: "window",
            states: ["enabled", "focused"],
            supportedActions: ["focus"],
            children: [...elements.values()],
          },
        ],
      };
    },
    async findElements(req: BackendFindRequest) {
      waitPollCount += 1;
      const matches = [...elements.values()].filter((el) => {
        if (req.role && el.role !== req.role) return false;
        if (req.name && !el.name.toLowerCase().includes(req.name.toLowerCase())) return false;
        return true;
      });
      return {
        windowId: win.windowId,
        matches: matches.slice(0, req.maxResults),
        truncated: false,
      };
    },
    async readElement(elementId: string) {
      return elements.get(elementId) ?? null;
    },
    async act(req: BackendActRequest): Promise<BackendActResponse> {
      const el = elements.get(req.elementId);
      if (!el) {
        throw new DesktopToolError(createFailure("ELEMENT_STALE", "missing"));
      }
      if (req.action === "set_value") {
        elements.set(req.elementId, { ...el, value: req.value ?? "" });
      } else if (req.action === "press" || req.action === "focus") {
        elements.set(req.elementId, { ...el, states: ["enabled", "focused"] });
      }
      return { usedCursor: false };
    },
    async typeText(text: string, elementId?: string) {
      typedTexts.push(text);
      const el = elements.get(elementId ?? "txt-note");
      if (el && typeof el.value === "string") {
        elements.set(el.elementId, { ...el, value: el.value + text });
      }
    },
    async pressKeys(keys: string[]) {
      pressedKeys.push(keys);
    },
    async open(target: string) {
      return { target, launched: true };
    },
    async focusWindow(windowId: string) {
      return { windowId, focused: true, title: win.title };
    },
    async screenshot(_req: BackendScreenshotRequest) {
      return {
        metadata: {
          screenshotId: "shot-1",
          target: "window",
          windowId: win.windowId,
          width: 400,
          height: 300,
          originX: 50,
          originY: 60,
          scaleFactor: 2,
          capturedAt: new Date().toISOString(),
        },
        mimeType: "image/png",
        base64Png: "iVBORw0KGgo=",
      };
    },
    async pointer(req: BackendPointerRequest) {
      pointerCalls.push(req);
    },
    async getStatus(): Promise<BackendStatusInfo> {
      return {
        backendReady: true,
        permissions: {
          accessibility: { granted: true, required: true },
        },
      };
    },
    async dispose() {},
  };

  return {
    backend,
    elements,
    pointerCalls,
    typedTexts,
    pressedKeys,
    getWaitPolls: () => waitPollCount,
  };
}

describe("DesktopEngine", () => {
  it("performs accessibility set_value without cursor and returns before/after diff", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend } = createMockBackend();
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.act({
      elementId: "txt-note",
      action: "set_value",
      value: "안녕하세요",
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.usedCursor).toBe(false);
      expect(res.data.diff.changed).toBe(true);
      expect(res.data.after?.value).toBe("안녕하세요");
    }
  });

  it("returns structured non-fatal error with supportedActions when action is unsupported", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend } = createMockBackend();
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.act({ elementId: "btn-save", action: "toggle" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("ACTION_NOT_SUPPORTED");
      expect(res.error.supportedActions).toEqual(["press", "focus"]);
      expect(res.error.visionFallbackAvailable).toBe(true);
    }
  });

  it("refuses disabled elements with ELEMENT_DISABLED", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend } = createMockBackend();
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.act({ elementId: "btn-disabled", action: "press" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("ELEMENT_DISABLED");
    }
  });

  it("returns timedOut=true instead of failing when wait_for exceeds timeout", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend } = createMockBackend();
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.waitFor({
      condition: "appear",
      name: "NonExistentDialog",
      timeoutMs: 120,
      pollIntervalMs: 50,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.matched).toBe(false);
      expect(res.data.timedOut).toBe(true);
      expect(res.data.lastObserved).toBe("element not found");
    }
  });

  it("maps screenshot-relative pointer coordinates to screen coordinates", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend, pointerCalls } = createMockBackend();
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const shot = await engine.screenshot({ target: "window", windowId: "win-1" });
    expect(shot.ok).toBe(true);

    const click = await engine.pointer({
      action: "scroll",
      x: 10,
      y: 20,
      direction: "down",
      amount: 5,
    });
    expect(click.ok).toBe(true);
    expect(pointerCalls[0]).toEqual({
      action: "scroll",
      screenX: 70,
      screenY: 100,
      toScreenX: undefined,
      toScreenY: undefined,
      direction: "down",
      amount: 5,
    });
  });

  it("uses set_value in type_text when preferSetValue is true and supported", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend, typedTexts } = createMockBackend();
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.typeText({ elementId: "txt-note", text: "한글 입력 테스트" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.method).toBe("set_value");
    }
    expect(typedTexts).toEqual([]);
  });

  it("preserves existing field text by using keyboard insert mode when field is non-empty", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend, elements, typedTexts } = createMockBackend();
    elements.set("txt-note", {
      elementId: "txt-note",
      name: "Editor",
      role: "text_input",
      value: "existing ",
      states: ["enabled"],
      supportedActions: ["set_value", "focus"],
    });
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.typeText({ elementId: "txt-note", text: "more" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.method).toBe("keyboard");
    }
    expect(typedTexts).toEqual(["more"]);

    const replaced = await engine.typeText({
      elementId: "txt-note",
      text: "fresh",
      mode: "replace",
    });
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      expect(replaced.data.method).toBe("set_value");
    }
  });

  it("accepts negative multi-monitor coordinates in screen coordinateSpace", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend, pointerCalls } = createMockBackend();
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.pointer({
      action: "click",
      x: -300,
      y: -50,
      coordinateSpace: "screen",
    });
    expect(res.ok).toBe(true);
    expect(pointerCalls[0]?.screenX).toBe(-300);
    expect(pointerCalls[0]?.screenY).toBe(-50);
  });

  it("judges accessibility sparsity on the unpruned tree even when role filter yields empty", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend } = createMockBackend();
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.readTree({ roles: ["slider"] });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.returnedCount).toBe(0);
      expect(res.data.visionFallbackRecommended).toBe(false);
    }
  });

  it("reports verificationError instead of false removal when post-action readElement throws", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend } = createMockBackend();
    let reads = 0;
    const origRead = backend.readElement.bind(backend);
    backend.readElement = async (id: string) => {
      reads += 1;
      if (reads === 2) throw new Error("transient IPC timeout");
      return origRead(id);
    };
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.act({ elementId: "btn-save", action: "press" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.diff.changed).toBe(false);
      expect(res.data.verificationError).toContain("transient IPC timeout");
    }
  });

  it("does not treat undefined element value as empty in insert mode and requires set_value for replace mode", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend, elements, typedTexts } = createMockBackend();
    elements.set("txt-unknown", {
      elementId: "txt-unknown",
      name: "Unknown Value Box",
      role: "text_input",
      states: ["enabled"],
      supportedActions: ["set_value", "focus"],
    });
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const insertRes = await engine.typeText({ elementId: "txt-unknown", text: "abc" });
    expect(insertRes.ok).toBe(true);
    if (insertRes.ok) {
      expect(insertRes.data.method).toBe("keyboard");
    }
    expect(typedTexts).toEqual(["abc"]);

    const refused = await engine.typeText({
      elementId: "txt-unknown",
      text: "xyz",
      preferSetValue: false,
      mode: "replace",
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe("ACTION_NOT_SUPPORTED");
    }
  });

  it("inserts into a non-empty field through accessibility insertion when the backend supports it", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend, elements, typedTexts } = createMockBackend();
    elements.set("txt-note", {
      elementId: "txt-note",
      name: "Editor",
      role: "text_input",
      value: "기존 내용",
      states: ["enabled"],
      supportedActions: ["set_value", "focus"],
    });
    backend.insertText = async (text: string, elementId: string) => {
      const el = elements.get(elementId);
      const expected = (el?.value ?? "") + text;
      if (el) elements.set(elementId, { ...el, value: expected });
      return {
        inserted: true,
        method: "selected_text" as const,
        position: "caret" as const,
        expectedValue: expected,
      };
    };
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.typeText({ elementId: "txt-note", text: " 삽입 테스트 한글" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.method).toBe("selected_text");
      expect(res.data.insertedAt).toBe("caret");
      expect(res.data.verification?.matched).toBe(true);
    }
    expect(typedTexts).toEqual([]);
    expect(elements.get("txt-note")?.value).toBe("기존 내용 삽입 테스트 한글");
  });

  it("falls back to the keyboard when accessibility insertion is unavailable", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend, elements, typedTexts } = createMockBackend();
    elements.set("txt-note", {
      elementId: "txt-note",
      name: "Editor",
      role: "text_input",
      value: "existing ",
      states: ["enabled"],
      supportedActions: ["set_value", "focus"],
    });
    backend.insertText = async () => ({ inserted: false, reason: "not settable" });
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.typeText({ elementId: "txt-note", text: "more" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.method).toBe("keyboard");
      expect(res.data.fallback).toBe(true);
    }
    expect(typedTexts).toEqual(["more"]);
  });

  it("returns VERIFY_FAILED when type_text reports success but the value did not change", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend, elements } = createMockBackend();
    elements.set("txt-note", {
      elementId: "txt-note",
      name: "Editor",
      role: "text_input",
      value: "hello ",
      states: ["enabled"],
      supportedActions: ["set_value", "focus"],
    });
    // Simulate the silent macOS keyboard drop: the call succeeds but nothing is typed.
    backend.typeText = async () => {};
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.typeText({ elementId: "txt-note", text: "삽입 테스트 한글" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("VERIFY_FAILED");
      expect(res.error.hint).toBeTruthy();
    }
  });

  it("returns VERIFY_FAILED when accessibility insertion lands a different value", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "dcm-eng-"));
    tempDirs.push(logDir);
    const { backend, elements } = createMockBackend();
    elements.set("txt-note", {
      elementId: "txt-note",
      name: "Editor",
      role: "text_input",
      value: "abc",
      states: ["enabled"],
      supportedActions: ["set_value", "focus"],
    });
    backend.insertText = async () => ({
      inserted: true,
      method: "accessibility" as const,
      position: "end" as const,
      expectedValue: "abcXYZ",
    });
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    const res = await engine.typeText({ elementId: "txt-note", text: "XYZ" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("VERIFY_FAILED");
  });
});
