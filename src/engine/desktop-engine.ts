import type { z } from "zod";
import { selectBackend } from "../backends/select.js";
import type { DesktopBackend } from "../backends/types.js";
import { ActionLogger, type ActionLoggerOptions } from "../logging/action-logger.js";
import { DesktopToolError, fail, ok } from "../model/errors.js";
import {
  actInputSchema,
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
  FindElementsResult,
  FocusWindowResult,
  OpenResult,
  PointerResult,
  PressKeysResult,
  ScreenshotResult,
  StatusResult,
  ToolResponse,
  TreeReadResult,
  TypeTextResult,
  WaitResult,
  WindowInfo,
} from "../model/types.js";
import { VisionCoordinateStore } from "../vision/coordinates.js";

export interface DesktopEngineOptions {
  backend?: DesktopBackend;
  logger?: ActionLogger;
  loggerOptions?: ActionLoggerOptions;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class DesktopEngine {
  private readonly backend: DesktopBackend;
  private readonly logger: ActionLogger;
  private readonly vision: VisionCoordinateStore;

  constructor(options: DesktopEngineOptions = {}) {
    this.backend = options.backend ?? selectBackend();
    this.logger = options.logger ?? new ActionLogger(options.loggerOptions);
    this.vision = new VisionCoordinateStore();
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

    try {
      response = await handler(input);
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

    await this.logger.log({
      timestamp: new Date().toISOString(),
      tool,
      ...(target !== undefined ? { target } : {}),
      ok: response.ok,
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

  async typeText(rawInput?: unknown): Promise<ToolResponse<TypeTextResult>> {
    return this.runTool<import("../model/schemas.js").TypeTextInput, TypeTextResult>(
      "type_text",
      typeTextInputSchema,
      rawInput,
      (i) => i.elementId ?? "focused",
      async (input) => {
        if (input.elementId) {
          const before = await this.backend.readElement(input.elementId);
          if (!before) {
            return fail("ELEMENT_STALE", `Element "${input.elementId}" is no longer available.`, {
              hint: "Call read_tree or find_elements to get a fresh elementId.",
            });
          }
          if (before.states.includes("disabled")) {
            return fail(
              "ELEMENT_DISABLED",
              `Element "${input.elementId}" is disabled and cannot receive text.`,
            );
          }
          const supportsSetValue = before.supportedActions.includes("set_value");
          const isKnownEmpty = before.value === "";
          if (input.mode === "replace") {
            if (!supportsSetValue || !input.preferSetValue) {
              return fail(
                "ACTION_NOT_SUPPORTED",
                `Element "${input.elementId}" cannot be atomically replaced without set_value.`,
                {
                  hint: supportsSetValue
                    ? "Set preferSetValue=true to replace via accessibility set_value, or clear the field explicitly with press_keys before calling type_text in insert mode."
                    : "Element does not support accessibility set_value. Focus it and clear with press_keys before calling type_text in insert mode.",
                  supportedActions: before.supportedActions,
                  visionFallbackAvailable: true,
                },
              );
            }
            await this.backend.act({
              elementId: input.elementId,
              action: "set_value",
              value: input.text,
              amount: 1,
            });
            const after = await this.backend.readElement(input.elementId).catch(() => null);
            return ok({
              length: input.text.length,
              method: "set_value",
              targetElementId: input.elementId,
              diff: diffElement(before, after),
            });
          }
          if (input.preferSetValue && supportsSetValue && isKnownEmpty) {
            await this.backend.act({
              elementId: input.elementId,
              action: "set_value",
              value: input.text,
              amount: 1,
            });
            const after = await this.backend.readElement(input.elementId).catch(() => null);
            return ok({
              length: input.text.length,
              method: "set_value",
              targetElementId: input.elementId,
              diff: diffElement(before, after),
            });
          }
          if (before.supportedActions.includes("focus")) {
            await this.backend.act({
              elementId: input.elementId,
              action: "focus",
              amount: 1,
            });
          }
          await this.backend.typeText(input.text, input.elementId);
          const after = await this.backend.readElement(input.elementId).catch(() => null);
          return ok({
            length: input.text.length,
            method: "keyboard",
            targetElementId: input.elementId,
            diff: diffElement(before, after),
          });
        }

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
        await this.backend.pressKeys(input.keys, input.elementId);
        return ok({ keys: input.keys });
      },
    );
  }

  async open(rawInput?: unknown): Promise<ToolResponse<OpenResult>> {
    return this.runTool(
      "open",
      openInputSchema,
      rawInput,
      (i) => i.target,
      async (input) => {
        const res = await this.backend.open(input.target, input.args);
        return ok(res);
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
