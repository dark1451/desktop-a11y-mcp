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

const LINUX_APT_INSTALL =
  "sudo apt install python3 python3-gi gir1.2-atspi-2.0 at-spi2-core libx11-6 libxtst6";

function resolveLinuxHelperSource(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "..", "native", "linux", "DesktopA11yLinux.py");
}

export class LinuxBackend implements DesktopBackend {
  readonly name = "linux-atspi-x11";
  readonly platform: NodeJS.Platform = "linux";

  private readonly helper: NdjsonHelperClient;

  constructor(options?: { pythonCommand?: string; scriptPath?: string }) {
    const interpreter = options?.pythonCommand ?? process.env.DESKTOP_A11Y_PYTHON ?? "python3";
    const scriptPath = options?.scriptPath ?? resolveLinuxHelperSource();
    this.helper = new NdjsonHelperClient({
      cacheKeyPrefix: "desktop-a11y-linux",
      interpreter,
      interpreterArgs: ["-u"],
      scriptPath,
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
    try {
      return await this.helper.call<BackendStatusInfo>("status", {});
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        backendReady: false,
        permissions: {
          accessibility: {
            granted: false,
            required: true,
            settingsLocation: "Desktop Settings > Accessibility (org.a11y.Status IsEnabled)",
            note: `Linux Python helper failed to start: ${detail}. Install dependencies with: ${LINUX_APT_INSTALL}`,
          },
        },
        missingDependencies: ["python3", "python3-gi", "gir1.2-atspi-2.0", "at-spi2-core"],
        installCommand: LINUX_APT_INSTALL,
      };
    }
  }

  async dispose(): Promise<void> {
    await this.helper.dispose();
  }
}
