import { LinuxBackend } from "./linux/linux-backend.js";
import { MacosBackend } from "./macos/macos-backend.js";
import type { DesktopBackend } from "./types.js";
import { UnsupportedBackend } from "./unsupported.js";
import { WindowsBackend } from "./windows/windows-backend.js";

export function selectBackend(platform: NodeJS.Platform = process.platform): DesktopBackend {
  if (platform === "win32") {
    return new WindowsBackend();
  }
  if (platform === "darwin") {
    return new MacosBackend();
  }
  if (platform === "linux") {
    return new LinuxBackend();
  }
  return new UnsupportedBackend(platform);
}
