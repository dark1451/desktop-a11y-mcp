import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BackendPointerRequest,
  BackendScreenshotRequest,
  DesktopBackend,
} from "../backends/types.js";
import { VisionCoordinateStore } from "../vision/coordinates.js";
import { createDesktopEngine } from "./desktop-engine.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("coordinate mapping for region captures and DPI scaling", () => {
  it("maps region screenshot pixels through the region origin (Windows/Linux scale 1)", () => {
    const store = new VisionCoordinateStore();
    store.record({
      screenshotId: "region-1",
      target: "region",
      width: 300,
      height: 200,
      originX: 1200,
      originY: 640,
      scaleFactor: 1,
      capturedAt: new Date().toISOString(),
    });
    expect(store.resolvePoint(150, 100, "screenshot", "region-1")).toEqual({
      screenX: 1350,
      screenY: 740,
      screenshotId: "region-1",
    });
  });

  it("maps Retina region pixels with scaleFactor 0.5 to screen points", () => {
    const store = new VisionCoordinateStore();
    store.record({
      screenshotId: "region-2",
      target: "region",
      width: 600,
      height: 400,
      originX: 100,
      originY: 50,
      scaleFactor: 0.5,
      capturedAt: new Date().toISOString(),
    });
    expect(store.resolvePoint(300, 200, "screenshot", "region-2")).toEqual({
      screenX: 250,
      screenY: 150,
      screenshotId: "region-2",
    });
  });

  it("keeps an earlier region screenshot addressable by screenshotId after a later full screenshot", () => {
    const store = new VisionCoordinateStore();
    const base = { capturedAt: new Date().toISOString(), scaleFactor: 1 };
    store.record({
      ...base,
      screenshotId: "region-3",
      target: "region",
      width: 200,
      height: 100,
      originX: 800,
      originY: 400,
    });
    store.record({
      ...base,
      screenshotId: "full-1",
      target: "full",
      width: 1920,
      height: 1080,
      originX: 0,
      originY: 0,
    });
    expect(store.resolvePoint(20, 10, "screenshot", "region-3")).toMatchObject({
      screenX: 820,
      screenY: 410,
    });
    expect(store.resolvePoint(20, 10, "screenshot")).toMatchObject({ screenX: 20, screenY: 10 });
  });
});

function backendWithShots(): { backend: DesktopBackend; pointerCalls: BackendPointerRequest[] } {
  const pointerCalls: BackendPointerRequest[] = [];
  let seq = 0;
  const backend = {
    platform: "linux",
    name: "mock",
    async screenshot(req: BackendScreenshotRequest) {
      seq += 1;
      const region = req.target === "region" ? req.region : undefined;
      return {
        metadata: {
          screenshotId: "mock-shot-" + String(seq),
          target: req.target,
          width: region ? region.width * 2 : 1920,
          height: region ? region.height * 2 : 1080,
          originX: region ? region.x : 0,
          originY: region ? region.y : 0,
          scaleFactor: region ? 0.5 : 1,
          capturedAt: new Date().toISOString(),
        },
        mimeType: "image/png" as const,
        base64Png: "iVBORw0KGgo=",
      };
    },
    async pointer(req: BackendPointerRequest) {
      pointerCalls.push(req);
    },
    async readTree() {
      return {
        window: {
          windowId: "w",
          appName: "a",
          pid: 1,
          title: "t",
          isFocused: true,
          isMinimized: false,
        },
        elements: [
          { elementId: "e1", name: "One", role: "button", states: [], supportedActions: ["press"] },
        ],
      };
    },
    async findElements() {
      return { windowId: "w", matches: [], truncated: false };
    },
    async pressKeys() {},
    async dispose() {},
  } as unknown as DesktopBackend;
  return { backend, pointerCalls };
}

async function readLog(dir: string): Promise<Record<string, unknown>[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
  const lines: Record<string, unknown>[] = [];
  for (const f of files) {
    const text = await readFile(path.join(dir, f), "utf8");
    for (const line of text.split("\n")) if (line.trim()) lines.push(JSON.parse(line));
  }
  return lines;
}

describe("action log details", () => {
  it("logs screenshot geometry and pointer coordinate mapping without image data", async () => {
    const logDir = await mkdtemp(path.join(os.tmpdir(), "da11y-log-details-"));
    tempDirs.push(logDir);
    const { backend, pointerCalls } = backendWithShots();
    const engine = createDesktopEngine({ backend, loggerOptions: { logDir } });

    await engine.screenshot({
      target: "region",
      region: { x: 500, y: 300, width: 100, height: 80 },
    });
    await engine.pointer({ action: "click", x: 40, y: 20, screenshotId: "mock-shot-1" });
    await engine.readTree({});
    await engine.findElements({ role: "button" });
    await engine.pressKeys({ keys: ["Ctrl", "C"] });
    await engine.pointer({ action: "click", x: 9999, y: 5 });

    expect(pointerCalls[0]).toMatchObject({ screenX: 520, screenY: 310 });

    const entries = await readLog(logDir);
    const shot = entries.find((e) => e.tool === "screenshot");
    expect(shot?.details).toMatchObject({
      target: "region",
      requestedRegion: { x: 500, y: 300, width: 100, height: 80 },
      width: 200,
      height: 160,
      originX: 500,
      originY: 300,
      scaleFactor: 0.5,
      byteSize: 8,
    });

    const clicks = entries.filter((e) => e.tool === "pointer");
    expect(clicks[0]?.details).toMatchObject({
      action: "click",
      coordinateSpace: "screenshot",
      x: 40,
      y: 20,
      screenX: 520,
      screenY: 310,
      screenshotId: "mock-shot-1",
      scaleFactor: 0.5,
      originX: 500,
      originY: 300,
      screenshotWidth: 200,
      screenshotHeight: 160,
    });
    expect(clicks[1]?.ok).toBe(false);
    expect(clicks[1]?.details).toMatchObject({ coordinateSpace: "screenshot", x: 9999, y: 5 });

    expect(entries.find((e) => e.tool === "read_tree")?.details).toMatchObject({
      returnedCount: 1,
      truncated: false,
    });
    expect(entries.find((e) => e.tool === "find_elements")?.details).toMatchObject({
      matchCount: 0,
      truncated: false,
    });
    expect(entries.find((e) => e.tool === "press_keys")?.details).toMatchObject({
      keys: ["Ctrl", "C"],
    });
    expect(JSON.stringify(entries)).not.toContain("iVBORw0KGgo");
  });
});
