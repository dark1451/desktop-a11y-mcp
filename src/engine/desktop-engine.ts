import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import { setHelperEventListener } from "../backends/helper-process.js";
import { selectBackend } from "../backends/select.js";
import type { BackendInsertResult, DesktopBackend } from "../backends/types.js";
import {
  type AppCatalogEntry,
  collectLinuxCatalog,
  collectMacCatalog,
  collectWindowsCatalog,
  isHandlerUrl,
  type ProcessSnapshotEntry,
  rankApps,
  readInternetShortcutUrl,
  snapshotProcesses,
} from "../discovery/app-discovery.js";
import { resolveLaunchNames } from "../discovery/launch-target.js";
import { ActionLogger, type ActionLoggerOptions, maskText } from "../logging/action-logger.js";
import { DesktopToolError, fail, ok } from "../model/errors.js";
import {
  actInputSchema,
  findAppInputSchema,
  findElementsInputSchema,
  focusWindowInputSchema,
  listWindowsInputSchema,
  openInputSchema,
  pointerInputSchema,
  pressKeysInputSchema,
  readElementInputSchema,
  readTreeInputSchema,
  screenshotInputSchema,
  statusInputSchema,
  typeTextInputSchema,
  waitForInputSchema,
} from "../model/schemas.js";
import { diffElement, isSparseAccessibilityTree, pruneTree } from "../model/tree.js";
import type {
  ActResult,
  ElementSummary,
  FindAppResult,
  FindElementsResult,
  FocusWindowResult,
  OpenResult,
  PointerResult,
  PressKeysResult,
  ScreenshotResult,
  StatusResult,
  TextVerification,
  ToolResponse,
  TreeReadResult,
  TypeTextMethod,
  TypeTextResult,
  WaitResult,
  WindowInfo,
} from "../model/types.js";
import { VisionCoordinateStore } from "../vision/coordinates.js";

export interface DesktopEngineOptions {
  backend?: DesktopBackend;
  logger?: ActionLogger;
  loggerOptions?: ActionLoggerOptions;
  /** Override installed-app discovery (tests). */
  appCatalog?: () => Promise<AppCatalogEntry[]>;
  /** Override process listing used by open verification (tests). */
  processSnapshot?: () => Promise<ProcessSnapshotEntry[]>;
  /** Resolve names behind shortcuts and packaged apps (tests). */
  resolveLaunchNames?: (target: string) => Promise<string[]>;
  /** Poll interval for open verification. */
  openPollIntervalMs?: number;
}

interface CallTrace {
  method?: string;
  fallback?: boolean;
  verification?: TextVerification;
  details?: Record<string, unknown>;
}

const traceStorage = new AsyncLocalStorage<CallTrace>();

function currentTrace(): CallTrace | undefined {
  return traceStorage.getStore();
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function sameText(a: string, b: string): boolean {
  return a === b || normalizeNewlines(a) === normalizeNewlines(b);
}

function readPackageVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, "../../package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return parsed.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function summarizeTextArgs(
  tool: string,
  input: unknown,
): Record<string, ReturnType<typeof maskText>> | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const rec = input as Record<string, unknown>;
  const out: Record<string, ReturnType<typeof maskText>> = {};
  if (tool === "type_text" && typeof rec.text === "string") out.text = maskText(rec.text);
  if (tool === "act" && typeof rec.value === "string") out.value = maskText(rec.value);
  if (tool === "wait_for" && typeof rec.value === "string") out.value = maskText(rec.value);
  return Object.keys(out).length > 0 ? out : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Processes spawned by the process snapshot itself (Windows tasklist and its console host, macOS ps). */
const SNAPSHOT_PROCESS_NAMES = new Set(["tasklist.exe", "conhost.exe", "ps"]);

function pidKey(w: WindowInfo): string {
  return w.pid !== undefined ? "pid:" + String(w.pid) : "id:" + w.windowId;
}

function countByPid(windows: WindowInfo[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const w of windows) {
    const k = pidKey(w);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

/**
 * Windows are new when their process had no window before, or when that process now has more
 * windows than before. Title changes and window-id renumbering do not count as new windows.
 */
function findNewWindows(
  windows: WindowInfo[],
  before: Map<string, number>,
  beforeIds: Set<string>,
): WindowInfo[] {
  const after = countByPid(windows);
  const budget = new Map<string, number>();
  for (const [k, n] of after) {
    const extra = n - (before.get(k) ?? 0);
    if (extra > 0) budget.set(k, extra);
  }
  const out: WindowInfo[] = [];
  // Prefer windows whose id was not seen before, then fill remaining slots from the end.
  for (const preferUnseenId of [true, false]) {
    for (let i = windows.length - 1; i >= 0; i -= 1) {
      const w = windows[i];
      if (!w || out.includes(w)) continue;
      if (preferUnseenId && beforeIds.has(w.windowId)) continue;
      const k = pidKey(w);
      const n = budget.get(k) ?? 0;
      if (n > 0) {
        out.push(w);
        budget.set(k, n - 1);
      }
    }
  }
  return out;
}

/**
 * Fallback for targets whose name differs from the window (shortcuts, bundles, packaged app ids):
 * a window counts as already running when its process was running before the launch and the
 * exact name of the resolved application matches that window.
 */
function findResolvedWindow(
  windows: WindowInfo[],
  beforePids: Set<number>,
  names: string[],
): WindowInfo | undefined {
  const previous = windows.filter((w) => w.pid !== undefined && beforePids.has(w.pid));
  return previous.find((w) => {
    const app = (w.appName ?? "")
      .toLowerCase()
      .replace(/\.exe$/, "")
      .replace(/\s+/g, "");
    return names.some((name) => {
      const n = name.toLowerCase().replace(/\s+/g, "");
      return n.length > 0 && (app === n || findExistingWindow([w], name) !== undefined);
    });
  });
}

function targetStem(target: string): string {
  const base = target.split(/[\\/]/).pop() ?? target;
  return base
    .replace(/\.(exe|app|lnk|url|desktop)$/i, "")
    .toLowerCase()
    .replace(/\s+/g, "");
}

function findExistingWindow(windows: WindowInfo[], target: string): WindowInfo | undefined {
  const stem = targetStem(target);
  if (!stem) return undefined;
  return windows.find((w) => {
    const app = (w.appName ?? "").toLowerCase().replace(/\s+/g, "");
    const title = (w.title ?? "").toLowerCase().replace(/\s+/g, "");
    // Exact app-name match, or a title that is the app name or ends with it ("Doc - App").
    return (
      app === stem || title === stem || title.endsWith(`-${stem}`) || title.endsWith(`—${stem}`)
    );
  });
}

function launchName(value: string): string {
  return value
    .toLowerCase()
    .replace(/\.exe$/i, "")
    .replace(/\s+/g, "");
}

/** Identify targets that name an application, as opposed to a document, folder, or URL. */
async function isApplicationTarget(target: string): Promise<boolean> {
  const t = target.replace(/\/+$/, "");
  if (/^shell:AppsFolder[\\/]/i.test(t) || /\.(exe|app|lnk|desktop)$/i.test(t)) return true;
  if (isHandlerUrl(t)) return false;
  const base = t.split(/[\\/]/).pop() ?? t;
  if (!base || base.includes(".")) return false;
  try {
    if ((await stat(t)).isDirectory()) return false;
  } catch {
    // A bare application name need not exist as a local path.
  }
  return !/[\\/]/.test(t);
}

function relatedLaunchActivity(
  windows: WindowInfo[],
  processes: ProcessSnapshotEntry[],
  names: string[],
): { windows: WindowInfo[]; processes: ProcessSnapshotEntry[] } {
  const expected = new Set(names.map(launchName).filter(Boolean));
  const matchedProcesses = processes.filter((p) => expected.has(launchName(p.name)));
  const pids = new Set(matchedProcesses.map((p) => p.pid));
  const matchedWindows = windows.filter(
    (w) =>
      (w.pid !== undefined && pids.has(w.pid)) ||
      expected.has(launchName(w.appName ?? "")) ||
      names.some((name) => findExistingWindow([w], name) !== undefined),
  );
  return { windows: matchedWindows, processes: matchedProcesses };
}

export class DesktopEngine {
  private readonly backend: DesktopBackend;
  private readonly logger: ActionLogger;
  private readonly vision: VisionCoordinateStore;
  private readonly appCatalog: (() => Promise<AppCatalogEntry[]>) | undefined;
  private readonly processSnapshot: () => Promise<ProcessSnapshotEntry[]>;
  private readonly openPollIntervalMs: number;
  private readonly resolveLaunchNames: (target: string) => Promise<string[]>;

  constructor(options: DesktopEngineOptions = {}) {
    this.backend = options.backend ?? selectBackend();
    this.logger =
      options.logger ??
      new ActionLogger({ version: readPackageVersion(), ...(options.loggerOptions ?? {}) });
    this.vision = new VisionCoordinateStore();
    this.appCatalog = options.appCatalog;
    this.processSnapshot =
      options.processSnapshot ?? (() => snapshotProcesses(this.backend.platform));
    this.openPollIntervalMs = options.openPollIntervalMs ?? 250;
    this.resolveLaunchNames =
      options.resolveLaunchNames ??
      (async (target: string) =>
        this.backend.platform === process.platform
          ? resolveLaunchNames(target, this.backend.platform)
          : []);
    setHelperEventListener((event) => {
      void this.logger.logHelper(event);
    });
  }

  private async runTool<TInput, TOutput>(
    tool: string,
    schema: z.ZodType<TInput>,
    rawInput: unknown,
    targetOf: (input: TInput) => string | undefined,
    handler: (input: TInput) => Promise<ToolResponse<TOutput>>,
  ): Promise<ToolResponse<TOutput>> {
    const started = performance.now();
    const parsed = schema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      const msg = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; ");
      const res = fail("INVALID_INPUT", `Invalid input for ${tool}: ${msg}`);
      await this.logger.log({
        timestamp: new Date().toISOString(),
        tool,
        ok: false,
        errorCode: res.error.code,
        errorMessage: res.error.message,
        durationMs: Math.round(performance.now() - started),
      });
      return res;
    }

    const input = parsed.data;
    const target = targetOf(input);
    let response: ToolResponse<TOutput>;

    const trace: CallTrace = {};
    try {
      response = await traceStorage.run(trace, () => handler(input));
    } catch (err) {
      if (err instanceof DesktopToolError) {
        response = { ok: false, error: err.failure };
      } else {
        const message = err instanceof Error ? err.message : String(err);
        response = fail("ACTION_FAILED", message, {
          visionFallbackAvailable: true,
        });
      }
    }

    const screenshotId =
      response.ok &&
      typeof response.data === "object" &&
      response.data !== null &&
      "metadata" in response.data &&
      typeof (response.data as { metadata?: { screenshotId?: unknown } }).metadata?.screenshotId ===
        "string"
        ? (response.data as { metadata: { screenshotId: string } }).metadata.screenshotId
        : undefined;

    const textSummary = summarizeTextArgs(tool, input);
    await this.logger.log({
      timestamp: new Date().toISOString(),
      tool,
      ...(target !== undefined ? { target } : {}),
      ok: response.ok,
      ...(trace.method !== undefined ? { method: trace.method } : {}),
      ...(trace.fallback !== undefined ? { fallback: trace.fallback } : {}),
      ...(trace.verification !== undefined ? { verification: trace.verification } : {}),
      ...(trace.details !== undefined ? { details: trace.details } : {}),
      ...(textSummary !== undefined ? { text: textSummary } : {}),
      ...(this.logger.debug ? { args: input, result: response } : {}),
      ...(!response.ok
        ? { errorCode: response.error.code, errorMessage: response.error.message }
        : {}),
      ...(screenshotId !== undefined ? { screenshotId } : {}),
      durationMs: Math.round(performance.now() - started),
    });

    return response;
  }

  async listWindows(rawInput?: unknown): Promise<ToolResponse<{ windows: WindowInfo[] }>> {
    return this.runTool(
      "list_windows",
      listWindowsInputSchema,
      rawInput,
      () => undefined,
      async (input) => {
        const windows = await this.backend.listWindows(input.includeMinimized);
        return ok({ windows });
      },
    );
  }

  async readTree(rawInput?: unknown): Promise<ToolResponse<TreeReadResult>> {
    return this.runTool(
      "read_tree",
      readTreeInputSchema,
      rawInput,
      (i) => i.rootElementId ?? i.windowId ?? "focused",
      async (input) => {
        const raw = await this.backend.readTree({
          windowId: input.windowId,
          rootElementId: input.rootElementId,
          maxDepth: input.maxDepth,
          maxElements: input.maxElements,
          visibleOnly: input.visibleOnly,
        });
        const pruned = pruneTree(raw.elements, {
          maxDepth: input.maxDepth,
          maxElements: input.maxElements,
          roles: input.roles,
          visibleOnly: input.visibleOnly,
        });
        const sparsity = isSparseAccessibilityTree(raw.elements);
        const result: TreeReadResult = {
          window: raw.window,
          elements: pruned.elements,
          totalVisited: pruned.totalVisited,
          returnedCount: pruned.returnedCount,
          truncated: pruned.truncated,
          visionFallbackRecommended: sparsity.sparse,
        };
        if (pruned.continueHint !== undefined) result.continueHint = pruned.continueHint;
        if (sparsity.reason !== undefined) result.visionFallbackReason = sparsity.reason;
        const trace = currentTrace();
        if (trace) {
          trace.details = {
            totalVisited: pruned.totalVisited,
            returnedCount: pruned.returnedCount,
            truncated: pruned.truncated,
            visionFallbackRecommended: sparsity.sparse,
            maxDepth: input.maxDepth,
            maxElements: input.maxElements,
          };
        }
        return ok(result);
      },
    );
  }

  async findElements(rawInput?: unknown): Promise<ToolResponse<FindElementsResult>> {
    return this.runTool(
      "find_elements",
      findElementsInputSchema,
      rawInput,
      (i) => [i.windowId, i.role, i.name].filter(Boolean).join(":") || "all",
      async (input) => {
        if (!input.name && !input.role) {
          return fail(
            "INVALID_INPUT",
            "Provide at least one of name or role when calling find_elements.",
          );
        }
        const res = await this.backend.findElements({
          windowId: input.windowId,
          name: input.name,
          role: input.role,
          maxResults: input.maxResults,
        });
        const trace = currentTrace();
        if (trace) {
          trace.details = {
            matchCount: res.matches.length,
            truncated: res.truncated,
          };
        }
        return ok(res);
      },
    );
  }

  async readElement(rawInput?: unknown): Promise<ToolResponse<{ element: ElementSummary }>> {
    return this.runTool(
      "read_element",
      readElementInputSchema,
      rawInput,
      (i) => i.elementId,
      async (input) => {
        const element = await this.backend.readElement(input.elementId);
        if (!element) {
          return fail("ELEMENT_STALE", `Element "${input.elementId}" is no longer available.`, {
            hint: "Call read_tree or find_elements to obtain a fresh elementId.",
            visionFallbackAvailable: true,
          });
        }
        return ok({ element });
      },
    );
  }

  async act(rawInput?: unknown): Promise<ToolResponse<ActResult>> {
    return this.runTool(
      "act",
      actInputSchema,
      rawInput,
      (i) => `${i.action}:${i.elementId}`,
      async (input) => {
        if (input.action === "set_value" && input.value === undefined) {
          return fail("INVALID_INPUT", 'Action "set_value" requires the "value" field.');
        }
        if (input.action === "scroll" && input.direction === undefined) {
          return fail("INVALID_INPUT", 'Action "scroll" requires the "direction" field.');
        }

        const before = await this.backend.readElement(input.elementId);
        if (!before) {
          return fail("ELEMENT_STALE", `Element "${input.elementId}" is no longer available.`, {
            hint: "Re-read the tree with read_tree or find_elements to get a current elementId.",
            visionFallbackAvailable: true,
          });
        }

        if (before.states.includes("disabled")) {
          return fail(
            "ELEMENT_DISABLED",
            `Element "${input.elementId}" ("${before.name}") is disabled.`,
            {
              hint: "Check prerequisite controls or wait for the element to become enabled.",
              supportedActions: before.supportedActions,
              visionFallbackAvailable: false,
            },
          );
        }

        if (!before.supportedActions.includes(input.action)) {
          return fail(
            "ACTION_NOT_SUPPORTED",
            `Element "${input.elementId}" ("${before.name}", role="${before.role}") does not support "${input.action}".`,
            {
              hint:
                before.supportedActions.length > 0
                  ? `Use one of the supported actions: ${before.supportedActions.join(", ")}.`
                  : "No accessibility actions are advertised for this element. Consider screenshot + pointer fallback.",
              supportedActions: before.supportedActions,
              visionFallbackAvailable: true,
            },
          );
        }

        const actRes = await this.backend.act({
          elementId: input.elementId,
          action: input.action,
          value: input.value,
          direction: input.direction,
          amount: input.amount,
        });

        let after: ElementSummary | null = null;
        let verificationError: string | undefined;
        try {
          after = await this.backend.readElement(input.elementId);
        } catch (err) {
          verificationError = err instanceof Error ? err.message : String(err);
        }

        const diff =
          verificationError !== undefined
            ? { changed: false, changes: [] }
            : diffElement(before, after);
        const result: ActResult = {
          elementId: input.elementId,
          action: input.action,
          usedCursor: actRes.usedCursor,
          diff,
        };
        if (after) result.after = after;
        if (verificationError !== undefined) result.verificationError = verificationError;
        return ok(result);
      },
    );
  }

  /**
   * Re-reads the element value with a short bounded retry until `matches` holds.
   * Returns the last element read (or null) and whether the expectation was met.
   */
  private async verifyValue(
    elementId: string,
    matches: (value: string | undefined) => boolean,
  ): Promise<{ after: ElementSummary | null; matched: boolean; readable: boolean }> {
    const delays = [0, 50, 100, 150, 250];
    let after: ElementSummary | null = null;
    for (const delay of delays) {
      if (delay > 0) await sleep(delay);
      try {
        after = await this.backend.readElement(elementId);
      } catch {
        after = null;
      }
      if (after && typeof after.value === "string" && matches(after.value)) {
        return { after, matched: true, readable: true };
      }
    }
    const readable = after !== null && typeof after.value === "string";
    return { after, matched: false, readable };
  }

  async typeText(rawInput?: unknown): Promise<ToolResponse<TypeTextResult>> {
    return this.runTool<import("../model/schemas.js").TypeTextInput, TypeTextResult>(
      "type_text",
      typeTextInputSchema,
      rawInput,
      (i) => i.elementId ?? "focused",
      async (input) => {
        const trace = currentTrace();
        if (input.elementId) {
          const elementId = input.elementId;
          const before = await this.backend.readElement(elementId);
          if (!before) {
            return fail("ELEMENT_STALE", `Element "${elementId}" is no longer available.`, {
              hint: "Call read_tree or find_elements to get a fresh elementId.",
            });
          }
          if (before.states.includes("disabled")) {
            return fail(
              "ELEMENT_DISABLED",
              `Element "${elementId}" is disabled and cannot receive text.`,
            );
          }
          const supportsSetValue = before.supportedActions.includes("set_value");
          const isKnownEmpty = before.value === "" && !before.states.includes("password");
          const beforeValue = before.value;

          const finish = async (
            method: TypeTextMethod,
            matches: (value: string) => boolean,
            expectedLength: number | undefined,
            extra: Partial<TypeTextResult>,
          ): Promise<ToolResponse<TypeTextResult>> => {
            const check = await this.verifyValue(elementId, (v) => v !== undefined && matches(v));
            const actual = check.after?.value;
            const verification: TextVerification = check.readable
              ? {
                  verified: true,
                  matched: check.matched,
                  ...(expectedLength !== undefined ? { expectedLength } : {}),
                  actualLength: actual?.length ?? 0,
                }
              : { verified: false };
            if (trace) trace.verification = verification;
            // Password/secure fields expose an empty or masked value, so the read-back cannot
            // confirm or refute the write. Report it as unverified instead of failing.
            const unreadableByDesign = before.states.includes("password");
            if (unreadableByDesign) {
              verification.verified = false;
              delete verification.matched;
            }
            if (trace) trace.verification = verification;
            if (check.readable && !check.matched && !unreadableByDesign) {
              return fail(
                "VERIFY_FAILED",
                `type_text (${method}) on "${elementId}" did not produce the expected value.`,
                {
                  hint: "Read the element with read_element to inspect its current value. The text may not have been entered, or the control may transform input. Retry with mode=replace when the element supports set_value.",
                  visionFallbackAvailable: true,
                },
              );
            }
            const result: TypeTextResult = {
              length: input.text.length,
              method,
              targetElementId: elementId,
              diff: diffElement(before, check.after),
              verification,
              ...extra,
            };
            return ok(result);
          };

          if (input.mode === "replace") {
            if (!supportsSetValue || !input.preferSetValue) {
              return fail(
                "ACTION_NOT_SUPPORTED",
                `Element "${elementId}" cannot be atomically replaced without set_value.`,
                {
                  hint: supportsSetValue
                    ? "Set preferSetValue=true to replace via accessibility set_value, or clear the field explicitly with press_keys before calling type_text in insert mode."
                    : "Element does not support accessibility set_value. Focus it and clear with press_keys before calling type_text in insert mode.",
                  supportedActions: before.supportedActions,
                  visionFallbackAvailable: true,
                },
              );
            }
            if (trace) trace.method = "set_value";
            await this.backend.act({
              elementId,
              action: "set_value",
              value: input.text,
              amount: 1,
            });
            return finish("set_value", (v) => sameText(v, input.text), input.text.length, {});
          }
          if (input.preferSetValue && supportsSetValue && isKnownEmpty) {
            if (trace) trace.method = "set_value";
            await this.backend.act({
              elementId,
              action: "set_value",
              value: input.text,
              amount: 1,
            });
            return finish("set_value", (v) => sameText(v, input.text), input.text.length, {});
          }

          // Insert mode on a non-empty (or unknown-value) field: prefer accessibility
          // insertion at the caret, and use the keyboard only when that is unavailable.
          let fallback = false;
          let fallbackReason: string | undefined;
          if (this.backend.insertText) {
            let ins: BackendInsertResult | undefined;
            try {
              ins = await this.backend.insertText(input.text, elementId);
            } catch (err) {
              if (err instanceof DesktopToolError && err.failure.code === "ELEMENT_STALE")
                throw err;
              // The helper may have written the text before failing (timeout, crash, transport
              // error). Only fall back to the keyboard if the value is unchanged.
              const message = err instanceof Error ? err.message : String(err);
              const reread = await this.backend.readElement(elementId).catch(() => null);
              const unchanged =
                reread !== null &&
                typeof beforeValue === "string" &&
                typeof reread.value === "string" &&
                sameText(reread.value, beforeValue);
              if (!unchanged) {
                throw err;
              }
              ins = undefined;
              fallbackReason = message;
            }
            if (ins?.inserted) {
              const method: TypeTextMethod = ins.method ?? "accessibility";
              if (trace) trace.method = method;
              const expected = ins.expectedValue;
              const extra: Partial<TypeTextResult> = {};
              if (ins.position !== undefined) extra.insertedAt = ins.position;
              if (ins.position === "end" && ins.reason) extra.note = ins.reason;
              const matches =
                expected !== undefined
                  ? (v: string) => sameText(v, expected)
                  : (v: string) =>
                      normalizeNewlines(v).includes(normalizeNewlines(input.text)) &&
                      (beforeValue === undefined || !sameText(v, beforeValue));
              const expectedLength =
                expected !== undefined
                  ? expected.length
                  : beforeValue !== undefined
                    ? beforeValue.length + input.text.length
                    : undefined;
              return finish(method, matches, expectedLength, extra);
            }
            fallback = true;
            fallbackReason = fallbackReason ?? ins?.reason;
          } else {
            fallback = false;
          }

          if (before.supportedActions.includes("focus")) {
            await this.backend.act({
              elementId,
              action: "focus",
              amount: 1,
            });
          }
          if (trace) {
            trace.method = "keyboard";
            trace.fallback = fallback;
          }
          await this.backend.typeText(input.text, elementId);
          const extra: Partial<TypeTextResult> = { fallback };
          if (fallback && fallbackReason) {
            extra.note = `Accessibility insertion unavailable (${fallbackReason}); used keyboard input.`;
          }
          const needle = normalizeNewlines(input.text);
          return finish(
            "keyboard",
            (v) =>
              normalizeNewlines(v).includes(needle) &&
              (beforeValue === undefined || beforeValue === "" || !sameText(v, beforeValue)),
            beforeValue !== undefined ? beforeValue.length + input.text.length : undefined,
            extra,
          );
        }

        if (trace) trace.method = "keyboard";
        await this.backend.typeText(input.text);
        return ok({
          length: input.text.length,
          method: "keyboard",
        });
      },
    );
  }

  async pressKeys(rawInput?: unknown): Promise<ToolResponse<PressKeysResult>> {
    return this.runTool(
      "press_keys",
      pressKeysInputSchema,
      rawInput,
      (i) => i.keys.join("+"),
      async (input) => {
        const trace = currentTrace();
        if (trace) {
          trace.details = {
            keys: input.keys,
            ...(input.elementId !== undefined ? { elementId: input.elementId } : {}),
          };
        }
        await this.backend.pressKeys(input.keys, input.elementId);
        return ok({ keys: input.keys });
      },
    );
  }

  private async loadCatalog(): Promise<AppCatalogEntry[]> {
    if (this.appCatalog) return this.appCatalog();
    if (this.backend.platform === "win32") return collectWindowsCatalog();
    if (this.backend.platform === "darwin") return collectMacCatalog();
    if (this.backend.platform === "linux") return collectLinuxCatalog();
    throw new DesktopToolError({
      code: "UNSUPPORTED_PLATFORM",
      message: "App discovery is supported on Windows, macOS, and Linux only.",
    });
  }

  async findApp(rawInput?: unknown): Promise<ToolResponse<FindAppResult>> {
    return this.runTool(
      "find_app",
      findAppInputSchema,
      rawInput,
      (i) => i.query,
      async (input) => {
        const catalog = await this.loadCatalog();
        const ranked = rankApps(catalog, input.query, input.maxResults);
        const trace = currentTrace();
        if (trace) trace.method = `catalog:${String(catalog.length)}`;
        return ok({ query: input.query, apps: ranked.apps, truncated: ranked.truncated });
      },
    );
  }

  async open(rawInput?: unknown): Promise<ToolResponse<OpenResult>> {
    return this.runTool(
      "open",
      openInputSchema,
      rawInput,
      (i) => i.target,
      async (input): Promise<ToolResponse<OpenResult>> => {
        const timeoutMs = input.verifyTimeoutMs;
        const shortcutUrl = await readInternetShortcutUrl(input.target);
        const handedOff =
          isHandlerUrl(input.target) || (shortcutUrl !== undefined && isHandlerUrl(shortcutUrl));

        let beforeWindows: WindowInfo[] | undefined = [];
        let beforeProcs: ProcessSnapshotEntry[] | undefined = [];
        if (timeoutMs > 0) {
          beforeWindows = await this.backend.listWindows(true).catch(() => undefined);
          beforeProcs = await this.processSnapshot().catch(() => undefined);
        }

        const res = await this.backend.open(input.target, input.args);
        const trace = currentTrace();

        if (timeoutMs === 0) {
          if (trace) trace.method = "unverified";
          return ok({
            target: res.target,
            launched: res.launched,
            status: "unverified",
            verified: false,
            waitedMs: 0,
          });
        }

        if (beforeWindows === undefined || beforeProcs === undefined) {
          if (trace) trace.method = "unverified";
          return ok({
            target: res.target,
            launched: res.launched,
            status: "unverified",
            verified: false,
            hint: "The window or process list could not be read before launching, so the launch could not be verified.",
          });
        }

        // Window ids can change between polls on some platforms, so windows are matched by
        // process, app name, and title, counting duplicates.
        const beforeWindowKeys = countByPid(beforeWindows);
        const beforeWindowIds = new Set(beforeWindows.map((w) => w.windowId));
        const beforePids = new Set(beforeProcs.map((p) => p.pid));
        const started = performance.now();
        let newWindows: WindowInfo[] = [];
        let newProcesses: ProcessSnapshotEntry[] = [];
        let latestWindows: WindowInfo[] = beforeWindows;
        const correlated = !handedOff && (await isApplicationTarget(input.target));
        let resolvedPromise: Promise<string[]> | undefined;
        const resolvedNames = (): Promise<string[]> => {
          resolvedPromise ??= this.resolveLaunchNames(input.target).catch(() => [] as string[]);
          return resolvedPromise;
        };
        // Resolve Windows shortcuts/packaged apps and Linux .desktop files while the application is starting.
        if (
          correlated &&
          ((this.backend.platform === "win32" &&
            /(?:\.lnk$|^shell:AppsFolder[\\/])/i.test(input.target)) ||
            (this.backend.platform === "linux" && /\.desktop$/i.test(input.target)))
        ) {
          void resolvedNames();
        }
        let observedUnrelated = false;
        for (;;) {
          await sleep(this.openPollIntervalMs);
          latestWindows = await this.backend.listWindows(true).catch(() => latestWindows);
          newWindows = findNewWindows(latestWindows, beforeWindowKeys, beforeWindowIds);
          const procs = await this.processSnapshot().catch(() => []);
          newProcesses = procs.filter(
            (p) => !beforePids.has(p.pid) && !SNAPSHOT_PROCESS_NAMES.has(p.name.toLowerCase()),
          );
          if (correlated && (newWindows.length > 0 || newProcesses.length > 0)) {
            const names = [targetStem(input.target.replace(/\/+$/, ""))];
            let related = relatedLaunchActivity(newWindows, newProcesses, names);
            const launchedPid = res.launchedPid;
            if (launchedPid !== undefined && !beforePids.has(launchedPid)) {
              for (const p of newProcesses) {
                if (p.pid === launchedPid && !related.processes.includes(p))
                  related.processes.push(p);
              }
              for (const w of newWindows) {
                if (w.pid === launchedPid && !related.windows.includes(w)) related.windows.push(w);
              }
            }
            if (related.windows.length === 0 && related.processes.length === 0) {
              related = relatedLaunchActivity(newWindows, newProcesses, [
                ...names,
                ...(await resolvedNames()),
              ]);
            }
            if (related.windows.length === 0 && related.processes.length === 0) {
              observedUnrelated = true;
            }
            newWindows = related.windows;
            newProcesses = related.processes;
          }
          if (newWindows.length > 0 || newProcesses.length > 0) break;
          if (performance.now() - started >= timeoutMs) break;
        }
        const waitedMs = Math.round(performance.now() - started);

        const base = { target: res.target, launched: res.launched, waitedMs };
        if (newWindows.length > 0 || newProcesses.length > 0) {
          if (trace) trace.method = "appeared";
          return ok({
            ...base,
            status: "appeared",
            verified: true,
            ...(newWindows.length > 0 ? { newWindows } : {}),
            ...(newProcesses.length > 0 ? { newProcesses } : {}),
          });
        }
        if (handedOff) {
          if (trace) trace.method = "handed_off";
          return ok({
            ...base,
            status: "handed_off",
            verified: false,
            hint: "The target was handed to a registered URL or protocol handler. No new window or process was observed; check with list_windows whether the handler or the intended app appeared.",
          });
        }
        let existing = findExistingWindow(latestWindows, input.target);
        if (!existing && latestWindows.length > 0) {
          const names = await resolvedNames();
          existing = findResolvedWindow(latestWindows, beforePids, names);
        }
        if (existing) {
          if (trace) trace.method = "already_running";
          return ok({
            ...base,
            status: "already_running",
            verified: false,
            hint: "No new window or process appeared, but a window that matches the target was already open. It may have been activated or reused.",
          });
        }
        if (observedUnrelated) {
          if (trace) trace.method = "unverified";
          return ok({
            ...base,
            status: "unverified",
            verified: false,
            hint: "Other windows or processes appeared, but none could be associated with the requested application. Use list_windows to check whether the application opened.",
          });
        }
        if (trace) trace.method = "not_observed";
        return ok({
          ...base,
          status: "not_observed",
          verified: false,
          hint: "The OS accepted the launch request, but no new window or process appeared within verifyTimeoutMs. The target may not start when opened directly (for example an app that must be started by its launcher), may start slowly, or the name may be wrong. Use find_app to get the shortcut or launcher entry for the app, then open that launchTarget.",
        });
      },
    );
  }

  async focusWindow(rawInput?: unknown): Promise<ToolResponse<FocusWindowResult>> {
    return this.runTool(
      "focus_window",
      focusWindowInputSchema,
      rawInput,
      (i) => i.windowId,
      async (input) => {
        const res = await this.backend.focusWindow(input.windowId);
        return ok(res);
      },
    );
  }

  async waitFor(rawInput?: unknown): Promise<ToolResponse<WaitResult>> {
    return this.runTool<import("../model/schemas.js").WaitForInput, WaitResult>(
      "wait_for",
      waitForInputSchema,
      rawInput,
      (i) => i.elementId ?? i.name ?? i.role ?? i.condition,
      async (input) => {
        if (!input.elementId && !input.name && !input.role) {
          return fail(
            "INVALID_INPUT",
            "wait_for requires elementId, or at least one of name or role.",
          );
        }
        if (input.condition === "value_equals" && input.expectedValue === undefined) {
          return fail("INVALID_INPUT", 'Condition "value_equals" requires expectedValue.');
        }
        if (input.condition === "state_includes" && input.expectedState === undefined) {
          return fail("INVALID_INPUT", 'Condition "state_includes" requires expectedState.');
        }

        const start = performance.now();
        let lastObserved = "not checked yet";

        const probe = async (): Promise<ElementSummary | null> => {
          if (input.elementId) {
            return this.backend.readElement(input.elementId);
          }
          const found = await this.backend.findElements({
            windowId: input.windowId,
            name: input.name,
            role: input.role,
            maxResults: 1,
          });
          return found.matches[0] ?? null;
        };

        while (true) {
          const el = await probe();
          if (input.condition === "appear") {
            if (el) {
              return ok({
                matched: true,
                timedOut: false,
                elapsedMs: Math.round(performance.now() - start),
                element: el,
              });
            }
            lastObserved = "element not found";
          } else if (input.condition === "disappear") {
            if (!el) {
              return ok({
                matched: true,
                timedOut: false,
                elapsedMs: Math.round(performance.now() - start),
              });
            }
            lastObserved = `element still present ("${el.name}")`;
          } else if (input.condition === "value_equals") {
            if (el && el.value === input.expectedValue) {
              return ok({
                matched: true,
                timedOut: false,
                elapsedMs: Math.round(performance.now() - start),
                element: el,
              });
            }
            lastObserved = el ? `value="${el.value ?? ""}"` : "element not found";
          } else if (input.condition === "state_includes") {
            if (el && input.expectedState && el.states.includes(input.expectedState)) {
              return ok({
                matched: true,
                timedOut: false,
                elapsedMs: Math.round(performance.now() - start),
                element: el,
              });
            }
            lastObserved = el ? `states=[${el.states.join(",")}]` : "element not found";
          }

          const elapsed = performance.now() - start;
          if (elapsed >= input.timeoutMs) {
            return ok({
              matched: false,
              timedOut: true,
              elapsedMs: Math.round(elapsed),
              lastObserved,
            });
          }
          await sleep(Math.min(input.pollIntervalMs, Math.max(10, input.timeoutMs - elapsed)));
        }
      },
    );
  }

  async screenshot(rawInput?: unknown): Promise<ToolResponse<ScreenshotResult>> {
    return this.runTool(
      "screenshot",
      screenshotInputSchema,
      rawInput,
      (i) => i.windowId ?? i.target,
      async (input) => {
        if (input.target === "window" && !input.windowId) {
          return fail("INVALID_INPUT", 'target="window" requires windowId.');
        }
        if (input.target === "region" && !input.region) {
          return fail("INVALID_INPUT", 'target="region" requires region { x, y, width, height }.');
        }
        const shot = await this.backend.screenshot({
          target: input.target,
          windowId: input.windowId,
          region: input.region,
        });
        this.vision.record(shot.metadata);
        const trace = currentTrace();
        if (trace) {
          const meta = shot.metadata;
          trace.details = {
            target: meta.target,
            ...(meta.windowId !== undefined ? { windowId: meta.windowId } : {}),
            ...(input.target === "region" && input.region
              ? { requestedRegion: { ...input.region } }
              : {}),
            width: meta.width,
            height: meta.height,
            originX: meta.originX,
            originY: meta.originY,
            scaleFactor: meta.scaleFactor,
            byteSize: Buffer.byteLength(shot.base64Png, "base64"),
          };
        }
        return ok(shot);
      },
    );
  }

  async pointer(rawInput?: unknown): Promise<ToolResponse<PointerResult>> {
    return this.runTool(
      "pointer",
      pointerInputSchema,
      rawInput,
      (i) => `${i.action}@${i.x},${i.y}`,
      async (input) => {
        if (input.action === "drag" && (input.toX === undefined || input.toY === undefined)) {
          return fail("INVALID_INPUT", 'Pointer action "drag" requires toX and toY.');
        }
        if (input.action === "scroll" && !input.direction) {
          return fail("INVALID_INPUT", 'Pointer action "scroll" requires direction.');
        }

        const trace = currentTrace();
        const details: Record<string, unknown> = {
          action: input.action,
          coordinateSpace: input.coordinateSpace,
          x: input.x,
          y: input.y,
          ...(input.action === "drag" ? { toX: input.toX, toY: input.toY } : {}),
          ...(input.screenshotId !== undefined
            ? { requestedScreenshotId: input.screenshotId }
            : {}),
        };
        if (trace) trace.details = details;

        const startPt = this.vision.resolvePoint(
          input.x,
          input.y,
          input.coordinateSpace,
          input.screenshotId,
        );
        const endPt =
          input.action === "drag" && input.toX !== undefined && input.toY !== undefined
            ? this.vision.resolvePoint(
                input.toX,
                input.toY,
                input.coordinateSpace,
                input.screenshotId,
              )
            : undefined;

        details.screenX = startPt.screenX;
        details.screenY = startPt.screenY;
        if (endPt) {
          details.toScreenX = endPt.screenX;
          details.toScreenY = endPt.screenY;
        }
        if (input.coordinateSpace === "screenshot") {
          const usedId = startPt.screenshotId ?? input.screenshotId;
          const meta = this.vision.get(usedId);
          if (usedId !== undefined) details.screenshotId = usedId;
          if (meta) {
            details.screenshotId = meta.screenshotId;
            details.scaleFactor = meta.scaleFactor > 0 ? meta.scaleFactor : 1;
            details.originX = meta.originX;
            details.originY = meta.originY;
            details.screenshotWidth = meta.width;
            details.screenshotHeight = meta.height;
            details.screenshotTarget = meta.target;
          }
        }

        await this.backend.pointer({
          action: input.action,
          screenX: startPt.screenX,
          screenY: startPt.screenY,
          toScreenX: endPt?.screenX,
          toScreenY: endPt?.screenY,
          direction: input.direction,
          amount: input.amount,
        });

        const result: PointerResult = {
          action: input.action,
          screenX: startPt.screenX,
          screenY: startPt.screenY,
        };
        if (endPt) {
          result.toScreenX = endPt.screenX;
          result.toScreenY = endPt.screenY;
        }
        if (input.direction !== undefined) {
          result.direction = input.direction;
          result.amount = input.amount;
        }
        if (startPt.screenshotId !== undefined) {
          result.screenshotId = startPt.screenshotId;
        }
        return ok(result);
      },
    );
  }

  async status(rawInput?: unknown): Promise<ToolResponse<StatusResult>> {
    return this.runTool(
      "status",
      statusInputSchema,
      rawInput,
      () => "status",
      async () => {
        const info = await this.backend.getStatus();
        const result: StatusResult = {
          platform: this.backend.platform,
          backend: this.backend.name,
          backendReady: info.backendReady,
          permissions: info.permissions,
          logDirectory: this.logger.logDir,
          logRetentionDays: this.logger.retentionDays,
        };
        if (info.capabilities !== undefined) {
          result.capabilities = info.capabilities;
        }
        if (info.missingDependencies !== undefined) {
          result.missingDependencies = info.missingDependencies;
        }
        if (info.installCommand !== undefined) {
          result.installCommand = info.installCommand;
        }
        if (info.elevationNote !== undefined) {
          result.elevationNote = info.elevationNote;
        }
        return ok(result);
      },
    );
  }

  async dispose(): Promise<void> {
    await this.backend.dispose();
  }
}

export function createDesktopEngine(options?: DesktopEngineOptions): DesktopEngine {
  return new DesktopEngine(options);
}
