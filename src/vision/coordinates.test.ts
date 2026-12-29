import { describe, expect, it } from "vitest";
import { DesktopToolError } from "../model/errors.js";
import { VisionCoordinateStore } from "./coordinates.js";

describe("VisionCoordinateStore", () => {
  it("resolves screenshot-relative coordinates with origin and scaleFactor", () => {
    const store = new VisionCoordinateStore();
    store.record({
      screenshotId: "shot-1",
      target: "window",
      windowId: "win-1",
      width: 800,
      height: 600,
      originX: 100,
      originY: 200,
      scaleFactor: 2,
      capturedAt: new Date().toISOString(),
    });

    const pt = store.resolvePoint(50, 25, "screenshot");
    expect(pt).toEqual({ screenX: 200, screenY: 250, screenshotId: "shot-1" });
  });

  it("passes through screen coordinates without needing a screenshot", () => {
    const store = new VisionCoordinateStore();
    expect(store.resolvePoint(123.4, 456.6, "screen")).toEqual({ screenX: 123, screenY: 457 });
  });

  it("throws SCREENSHOT_NOT_FOUND when no screenshot was captured", () => {
    const store = new VisionCoordinateStore();
    expect(() => store.resolvePoint(10, 10, "screenshot")).toThrowError(DesktopToolError);
    try {
      store.resolvePoint(10, 10, "screenshot");
    } catch (err) {
      expect((err as DesktopToolError).failure.code).toBe("SCREENSHOT_NOT_FOUND");
    }
  });

  it("throws COORDINATE_OUT_OF_RANGE when coordinates exceed screenshot dimensions", () => {
    const store = new VisionCoordinateStore();
    store.record({
      screenshotId: "shot-2",
      target: "full",
      width: 100,
      height: 100,
      originX: 0,
      originY: 0,
      scaleFactor: 1,
      capturedAt: new Date().toISOString(),
    });
    try {
      store.resolvePoint(150, 50, "screenshot", "shot-2");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as DesktopToolError).failure.code).toBe("COORDINATE_OUT_OF_RANGE");
    }
  });
});
