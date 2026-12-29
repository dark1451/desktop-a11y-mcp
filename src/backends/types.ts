import type {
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
  pressKeys(keys: string[], elementId?: string): Promise<void>;
  open(target: string, args?: string[]): Promise<OpenResult>;
  focusWindow(windowId: string): Promise<FocusWindowResult>;
  screenshot(request: BackendScreenshotRequest): Promise<ScreenshotResult>;
  pointer(request: BackendPointerRequest): Promise<void>;
  getStatus(): Promise<BackendStatusInfo>;
  dispose(): Promise<void>;
}
