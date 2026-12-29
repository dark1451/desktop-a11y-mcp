import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ElementSummary,
  FocusWindowResult,
  OpenResult,
  ScreenshotResult,
  WindowInfo,
} from "../../model/types.js";
import { NdjsonHelperClient } from "../helper-process.js";
import type {
  BackendActRequest,
  BackendActResponse,
  BackendFindRequest,
  BackendInsertResult,
  BackendPointerRequest,
  BackendScreenshotRequest,
  BackendStatusInfo,
  BackendTreeRequest,
  BackendTreeResponse,
  DesktopBackend,
} from "../types.js";

function resolveWindowsSourcePath(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(dir, "../../../native/windows/DesktopA11yWin.cs");
}

function resolveCscPath(): string {
  const windir = process.env.WINDIR || "C:\\Windows";
  return path.join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
}

function resolveWpfDir(): string {
  const windir = process.env.WINDIR || "C:\\Windows";
  return path.join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "WPF");
}

export class WindowsBackend implements DesktopBackend {
  readonly name = "windows-uia";
  readonly platform: NodeJS.Platform = "win32";
  private readonly helper: NdjsonHelperClient;

  constructor(sourcePath: string = resolveWindowsSourcePath()) {
    this.helper = new NdjsonHelperClient({
      cacheKeyPrefix: "desktop-a11y-win",
      sourcePath,
      binaryExtension: ".exe",
      compile: async (src, out) => {
        const wpf = resolveWpfDir();
        return {
          command: resolveCscPath(),
          args: [
            "/nologo",
            "/optimize+",
            "/target:exe",
            `/out:${out}`,
            `/r:${path.join(wpf, "UIAutomationClient.dll")}`,
            `/r:${path.join(wpf, "UIAutomationTypes.dll")}`,
            `/r:${path.join(wpf, "WindowsBase.dll")}`,
            "/r:System.Drawing.dll",
            "/r:System.Windows.Forms.dll",
            "/r:System.Web.Extensions.dll",
            src,
          ],
        };
      },
    });
  }

  async listWindows(includeMinimized: boolean): Promise<WindowInfo[]> {
    return this.helper.call<WindowInfo[]>("list_windows", { includeMinimized });
  }

  async readTree(request: BackendTreeRequest): Promise<BackendTreeResponse> {
    return this.helper.call<BackendTreeResponse>("read_tree", { ...request });
  }

  async findElements(
    request: BackendFindRequest,
  ): Promise<{ windowId: string; matches: ElementSummary[]; truncated: boolean }> {
    return this.helper.call("find_elements", { ...request });
  }

  async readElement(elementId: string): Promise<ElementSummary | null> {
    return this.helper.call<ElementSummary | null>("read_element", { elementId });
  }

  async act(request: BackendActRequest): Promise<BackendActResponse> {
    return this.helper.call<BackendActResponse>("act", { ...request });
  }

  async typeText(text: string, elementId?: string): Promise<void> {
    await this.helper.call("type_text", { text, ...(elementId ? { elementId } : {}) });
  }

  async insertText(text: string, elementId: string): Promise<BackendInsertResult> {
    return this.helper.call<BackendInsertResult>("insert_text", { text, elementId });
  }

  async pressKeys(keys: string[], elementId?: string): Promise<void> {
    await this.helper.call("press_keys", { keys, ...(elementId ? { elementId } : {}) });
  }

  async open(target: string, args?: string[]): Promise<OpenResult> {
    return this.helper.call<OpenResult>("open", { target, ...(args ? { args } : {}) });
  }

  async focusWindow(windowId: string): Promise<FocusWindowResult> {
    return this.helper.call<FocusWindowResult>("focus_window", { windowId });
  }

  async screenshot(request: BackendScreenshotRequest): Promise<ScreenshotResult> {
    return this.helper.call<ScreenshotResult>("screenshot", { ...request });
  }

  async pointer(request: BackendPointerRequest): Promise<void> {
    await this.helper.call("pointer", { ...request });
  }

  async getStatus(): Promise<BackendStatusInfo> {
    return this.helper.call<BackendStatusInfo>("status", {});
  }

  async dispose(): Promise<void> {
    await this.helper.dispose();
  }
}
