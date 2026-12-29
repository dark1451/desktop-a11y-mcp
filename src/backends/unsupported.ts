import { createFailure, DesktopToolError } from "../model/errors.js";
import type {
  FocusWindowResult,
  OpenResult,
  ScreenshotResult,
  WindowInfo,
} from "../model/types.js";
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
} from "./types.js";

export class UnsupportedBackend implements DesktopBackend {
  readonly name = "unsupported";
  readonly platform: NodeJS.Platform;

  constructor(platform: NodeJS.Platform = process.platform) {
    this.platform = platform;
  }

  private unsupported(): never {
    throw new DesktopToolError(
      createFailure(
        "UNSUPPORTED_PLATFORM",
        `Desktop control backend is not available on platform "${this.platform}". Supported platforms are Windows (win32) and macOS (darwin).`,
        {
          hint: "Run desktop-control on Windows 10/11 or macOS.",
        },
      ),
    );
  }

  async listWindows(): Promise<WindowInfo[]> {
    this.unsupported();
  }
  async readTree(_request: BackendTreeRequest): Promise<BackendTreeResponse> {
    this.unsupported();
  }
  async findElements(_request: BackendFindRequest): Promise<{
    windowId: string;
    matches: import("../model/types.js").ElementSummary[];
    truncated: boolean;
  }> {
    this.unsupported();
  }
  async readElement(): Promise<import("../model/types.js").ElementSummary | null> {
    this.unsupported();
  }
  async act(_request: BackendActRequest): Promise<BackendActResponse> {
    this.unsupported();
  }
  async typeText(): Promise<void> {
    this.unsupported();
  }
  async pressKeys(): Promise<void> {
    this.unsupported();
  }
  async open(): Promise<OpenResult> {
    this.unsupported();
  }
  async focusWindow(): Promise<FocusWindowResult> {
    this.unsupported();
  }
  async screenshot(_request: BackendScreenshotRequest): Promise<ScreenshotResult> {
    this.unsupported();
  }
  async pointer(_request: BackendPointerRequest): Promise<void> {
    this.unsupported();
  }
  async getStatus(): Promise<BackendStatusInfo> {
    return {
      backendReady: false,
      permissions: {
        accessibility: {
          granted: false,
          required: true,
          note: `Platform "${this.platform}" is not supported.`,
        },
      },
    };
  }
  async dispose(): Promise<void> {}
}
