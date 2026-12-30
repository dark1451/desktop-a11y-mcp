export const ROLES = [
  "window",
  "button",
  "checkbox",
  "radio",
  "text_input",
  "list",
  "list_item",
  "table",
  "row",
  "tree",
  "tree_item",
  "menu",
  "menu_item",
  "tab",
  "tab_list",
  "link",
  "image",
  "text",
  "toolbar",
  "scroll_bar",
  "dialog",
  "combo_box",
  "slider",
  "group",
  "other",
] as const;

export type Role = (typeof ROLES)[number];

export const ELEMENT_STATES = [
  "enabled",
  "disabled",
  "focused",
  "selected",
  "checked",
  "expanded",
  "collapsed",
  "offscreen",
  "readonly",
  "password",
] as const;

export type ElementState = (typeof ELEMENT_STATES)[number];

export const ELEMENT_ACTIONS = [
  "press",
  "set_value",
  "select",
  "expand",
  "collapse",
  "toggle",
  "scroll",
  "focus",
] as const;

export type ElementAction = (typeof ELEMENT_ACTIONS)[number];

export const SCROLL_DIRECTIONS = ["up", "down", "left", "right"] as const;
export type ScrollDirection = (typeof SCROLL_DIRECTIONS)[number];

export const POINTER_ACTIONS = [
  "click",
  "double_click",
  "right_click",
  "drag",
  "scroll",
  "move",
] as const;
export type PointerAction = (typeof POINTER_ACTIONS)[number];

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowInfo {
  windowId: string;
  appName: string;
  pid: number;
  title: string;
  isFocused: boolean;
  isMinimized: boolean;
  bounds?: Rect;
}

export interface ElementNode {
  elementId: string;
  name: string;
  role: Role;
  nativeRole?: string;
  value?: string;
  states: ElementState[];
  bounds?: Rect;
  supportedActions: ElementAction[];
  children?: ElementNode[];
}

export interface TreeReadResult {
  window: WindowInfo;
  elements: ElementNode[];
  totalVisited: number;
  returnedCount: number;
  truncated: boolean;
  continueHint?: string;
  visionFallbackRecommended: boolean;
  visionFallbackReason?: string;
}

export interface ElementSummary {
  elementId: string;
  name: string;
  role: Role;
  value?: string;
  states: ElementState[];
  bounds?: Rect;
  supportedActions: ElementAction[];
}

export interface FindElementsResult {
  windowId: string;
  matches: ElementSummary[];
  truncated: boolean;
}

export interface ElementDiff {
  changed: boolean;
  changes: {
    field: "name" | "value" | "states" | "bounds" | "existed";
    before: unknown;
    after: unknown;
  }[];
}

export interface ActResult {
  elementId: string;
  action: ElementAction;
  usedCursor: boolean;
  diff: ElementDiff;
  after?: ElementSummary;
  verificationError?: string;
}

export type TypeTextMethod = "set_value" | "selected_text" | "accessibility" | "keyboard";

export interface TextVerification {
  /** Whether the element's value could be read back and checked. */
  verified: boolean;
  matched?: boolean;
  expectedLength?: number;
  actualLength?: number;
}

export interface TypeTextResult {
  length: number;
  method: TypeTextMethod;
  /** True when the preferred accessibility path was unavailable and another method was used. */
  fallback?: boolean;
  /** Where inserted text landed (insert mode through accessibility). */
  insertedAt?: "caret" | "selection" | "end";
  targetElementId?: string;
  diff?: ElementDiff;
  verification?: TextVerification;
  note?: string;
}

export interface PressKeysResult {
  keys: string[];
}

export type OpenStatus =
  /** A new window or process appeared after the launch. */
  | "appeared"
  /** No new window or process, but a window matching the target was already open. */
  | "already_running"
  /** The target was a URL or protocol handed to a registered handler; the outcome is not verified. */
  | "handed_off"
  /** No new window or process was observed within the verification window. */
  | "not_observed"
  /** Verification was disabled (verifyTimeoutMs = 0). */
  | "unverified";

export interface OpenResult {
  target: string;
  /** True when the OS accepted the launch request. */
  launched: boolean;
  status: OpenStatus;
  /** Process identifier returned by the OS launcher, used internally for verification. */
  launchedPid?: number;
  /** True only when a new window or process was observed. */
  verified: boolean;
  newWindows?: WindowInfo[];
  newProcesses?: { pid: number; name: string }[];
  waitedMs?: number;
  hint?: string;
}

export interface FindAppResult {
  query: string;
  apps: import("../discovery/app-discovery.js").RankedAppEntry[];
  truncated: boolean;
}

export interface FocusWindowResult {
  windowId: string;
  focused: boolean;
  title?: string;
}

export type WaitConditionType = "appear" | "disappear" | "value_equals" | "state_includes";

export interface WaitResult {
  matched: boolean;
  timedOut: boolean;
  elapsedMs: number;
  element?: ElementSummary;
  lastObserved?: string;
}

export interface ScreenshotMetadata {
  screenshotId: string;
  target: "full" | "window" | "region";
  windowId?: string;
  width: number;
  height: number;
  originX: number;
  originY: number;
  scaleFactor: number;
  capturedAt: string;
}

export interface ScreenshotResult {
  metadata: ScreenshotMetadata;
  mimeType: "image/png";
  base64Png: string;
}

export interface PointerResult {
  action: PointerAction;
  screenX: number;
  screenY: number;
  toScreenX?: number;
  toScreenY?: number;
  direction?: ScrollDirection;
  amount?: number;
  screenshotId?: string;
}

export interface PermissionEntry {
  granted: boolean;
  required: boolean;
  settingsLocation?: string;
  note?: string;
}

export interface BackendCapabilities {
  sessionType?: string;
  accessibilityTree?: boolean;
  textInput?: boolean;
  appDiscovery?: boolean;
  windowManagement?: boolean;
  keyboardAndPointer?: boolean;
  screenshot?: boolean;
}

export interface StatusResult {
  platform: NodeJS.Platform;
  backend: string;
  backendReady: boolean;
  permissions: {
    accessibility: PermissionEntry;
    screenRecording?: PermissionEntry;
  };
  capabilities?: BackendCapabilities;
  missingDependencies?: string[];
  installCommand?: string;
  elevationNote?: string;
  logDirectory: string;
  logRetentionDays: number;
}

export type ErrorCode =
  | "INVALID_INPUT"
  | "ELEMENT_NOT_FOUND"
  | "ELEMENT_STALE"
  | "WINDOW_NOT_FOUND"
  | "ACTION_NOT_SUPPORTED"
  | "ELEMENT_DISABLED"
  | "PERMISSION_DENIED"
  | "ELEVATED_TARGET"
  | "SCREENSHOT_NOT_FOUND"
  | "COORDINATE_OUT_OF_RANGE"
  | "UNSUPPORTED_PLATFORM"
  | "BACKEND_UNAVAILABLE"
  | "ACTION_FAILED"
  | "VERIFY_FAILED";

export interface ToolFailure {
  code: ErrorCode;
  message: string;
  hint?: string;
  supportedActions?: ElementAction[];
  visionFallbackAvailable?: boolean;
  settingsLocation?: string;
}

export type ToolResponse<T> = { ok: true; data: T } | { ok: false; error: ToolFailure };
