import type { DesktopBackend } from "./types.js";
import { UnsupportedBackend } from "./unsupported.js";

export function selectBackend(platform: NodeJS.Platform = process.platform): DesktopBackend {
  return new UnsupportedBackend(platform);
}
