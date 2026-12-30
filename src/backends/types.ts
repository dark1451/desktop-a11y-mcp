import type {
  BackendCapabilities,
  ElementAction,
  ElementNode,
  ElementSummary,
  FocusWindowResult,
  OpenResult,
  PermissionEntry,
  PointerAction,
  Rect,
  Role,
  ScreenshotResult,
  ScrollDirection,
  WindowInfo,
} from "../model/types.js";

export interface BackendTreeRequest {
  windowId?: string;
  rootElementId?: string;
  maxDepth: number;
  maxElements: number;
  visibleOnly: boolean;
}

export interface BackendTreeResponse {
  window: WindowInfo;
  elements: ElementNode[];
}

export interface BackendFindRequest {
  windowId?: string;
  name?: string;
  role?: Role;
  maxResults: number;
}

export interface BackendActRequest {
  elementId: string;
  action: ElementAction;
  value?: string;
  direction?: ScrollDirection;
  amount: number;
}

export interface BackendActResponse {
  usedCursor: boolean;
}

export interface BackendInsertResult {
  inserted: boolean;
  method?: "selected_text" | "accessibility";
  position?: "caret" | "selection" | "end";
  /** Exact value expected after the insertion, when the backend could compute it. */
  expectedValue?: string;
  reason?: string;
}

export interface BackendPointerRequest {
  action: PointerAction;
  screenX: number;
  screenY: number;
  toScreenX?: number;
  toScreenY?: number;
  direction?: ScrollDirection;
  amount: number;
}

export interface BackendScreenshotRequest {
  target: "full" | "window" | "region";
  windowId?: string;
  region?: Rect;
}

export interface BackendStatusInfo {
  backendReady: boolean;
  permissions: {
    accessibility: PermissionEntry;
    screenRecording?: PermissionEntry;
  };
  capabilities?: BackendCapabilities;
  missingDependencies?: string[];
  installCommand?: string;
  elevationNote?: string;
}

export interface DesktopBackend {
  readonly name: string;
  readonly platform: NodeJS.Platform;

  listWindows(includeMinimized: boolean): Promise<WindowInfo[]>;
  readTree(request: BackendTreeRequest): Promise<BackendTreeResponse>;
  findElements(
    request: BackendFindRequest,
  ): Promise<{ windowId: string; matches: ElementSummary[]; truncated: boolean }>;
  readElement(elementId: string): Promise<ElementSummary | null>;
  act(request: BackendActRequest): Promise<BackendActResponse>;
  typeText(text: string, elementId?: string): Promise<void>;
  /**
   * Insert text at the element's caret/selection through accessibility, without keyboard events.
   * Returns `{ inserted: false }` when the element does not support accessibility insertion,
   * in which case the caller may fall back to keyboard input. Optional for backends.
   */
  insertText?(text: string, elementId: string): Promise<BackendInsertResult>;
  pressKeys(keys: string[], elementId?: string): Promise<void>;
  open(target: string, args?: string[]): Promise<OpenResult>;
  focusWindow(windowId: string): Promise<FocusWindowResult>;
  screenshot(request: BackendScreenshotRequest): Promise<ScreenshotResult>;
  pointer(request: BackendPointerRequest): Promise<void>;
  getStatus(): Promise<BackendStatusInfo>;
  dispose(): Promise<void>;
}
