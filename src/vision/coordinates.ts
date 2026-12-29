import { createFailure, DesktopToolError } from "../model/errors.js";
import type { ScreenshotMetadata } from "../model/types.js";

const MAX_HISTORY = 10;

export class VisionCoordinateStore {
  private readonly history = new Map<string, ScreenshotMetadata>();
  private latestId: string | null = null;

  record(meta: ScreenshotMetadata): void {
    this.history.set(meta.screenshotId, meta);
    this.latestId = meta.screenshotId;
    while (this.history.size > MAX_HISTORY) {
      const oldestKey = this.history.keys().next().value;
      if (oldestKey === undefined) break;
      this.history.delete(oldestKey);
    }
  }

  get(screenshotId?: string): ScreenshotMetadata | null {
    const id = screenshotId ?? this.latestId;
    if (!id) return null;
    return this.history.get(id) ?? null;
  }

  resolvePoint(
    x: number,
    y: number,
    coordinateSpace: "screenshot" | "screen",
    screenshotId?: string,
  ): { screenX: number; screenY: number; screenshotId?: string } {
    if (coordinateSpace === "screen") {
      return { screenX: Math.round(x), screenY: Math.round(y) };
    }

    const meta = this.get(screenshotId);
    if (!meta) {
      throw new DesktopToolError(
        createFailure(
          "SCREENSHOT_NOT_FOUND",
          screenshotId
            ? `Screenshot "${screenshotId}" was not found in recent history.`
            : "No recent screenshot is available to interpret screenshot-relative coordinates.",
          {
            hint: 'Call screenshot first, or pass coordinateSpace="screen" with physical screen coordinates.',
            visionFallbackAvailable: true,
          },
        ),
      );
    }

    if (x < 0 || y < 0 || x > meta.width || y > meta.height) {
      throw new DesktopToolError(
        createFailure(
          "COORDINATE_OUT_OF_RANGE",
          `Coordinate (${x}, ${y}) is outside screenshot "${meta.screenshotId}" bounds (${meta.width}x${meta.height}).`,
          {
            hint: `Use coordinates within 0..${meta.width} x 0..${meta.height}, or take a new screenshot.`,
            visionFallbackAvailable: true,
          },
        ),
      );
    }

    const scale = meta.scaleFactor > 0 ? meta.scaleFactor : 1;
    const screenX = Math.round(meta.originX + x * scale);
    const screenY = Math.round(meta.originY + y * scale);
    return { screenX, screenY, screenshotId: meta.screenshotId };
  }
}
