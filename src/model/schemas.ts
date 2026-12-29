import { z } from "zod";
import {
  ELEMENT_ACTIONS,
  ELEMENT_STATES,
  POINTER_ACTIONS,
  ROLES,
  SCROLL_DIRECTIONS,
} from "./types.js";

export const listWindowsInputSchema = z.object({
  includeMinimized: z.boolean().optional().default(true),
});

export const readTreeInputSchema = z.object({
  windowId: z.string().min(1).optional(),
  rootElementId: z.string().min(1).optional(),
  maxDepth: z.number().int().min(1).max(20).optional().default(6),
  maxElements: z.number().int().min(1).max(500).optional().default(150),
  roles: z.array(z.enum(ROLES)).optional(),
  visibleOnly: z.boolean().optional().default(true),
});

export const findElementsInputSchema = z.object({
  windowId: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  role: z.enum(ROLES).optional(),
  maxResults: z.number().int().min(1).max(100).optional().default(25),
});

export const readElementInputSchema = z.object({
  elementId: z.string().min(1),
});

export const actInputSchema = z.object({
  elementId: z.string().min(1),
  action: z.enum(ELEMENT_ACTIONS),
  value: z.string().optional(),
  direction: z.enum(SCROLL_DIRECTIONS).optional(),
  amount: z.number().int().min(1).max(50).optional().default(3),
});

export const typeTextInputSchema = z.object({
  text: z.string().min(1),
  elementId: z.string().min(1).optional(),
  preferSetValue: z.boolean().optional().default(true),
  mode: z.enum(["insert", "replace"]).optional().default("insert"),
});

export const pressKeysInputSchema = z.object({
  keys: z.array(z.string().min(1)).min(1).max(6),
  elementId: z.string().min(1).optional(),
});

export const openInputSchema = z.object({
  target: z.string().min(1),
  args: z.array(z.string()).optional(),
  verifyTimeoutMs: z.number().int().min(0).max(30_000).optional().default(5_000),
});

export const findAppInputSchema = z.object({
  query: z.string().min(1),
  maxResults: z.number().int().min(1).max(100).optional().default(20),
});

export const focusWindowInputSchema = z.object({
  windowId: z.string().min(1),
});

export const waitForInputSchema = z.object({
  condition: z.enum(["appear", "disappear", "value_equals", "state_includes"]),
  elementId: z.string().min(1).optional(),
  windowId: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  role: z.enum(ROLES).optional(),
  expectedValue: z.string().optional(),
  expectedState: z.enum(ELEMENT_STATES).optional(),
  timeoutMs: z.number().int().min(100).max(30_000).optional().default(5_000),
  pollIntervalMs: z.number().int().min(50).max(2_000).optional().default(200),
});

export const screenshotInputSchema = z.object({
  target: z.enum(["full", "window", "region"]).optional().default("full"),
  windowId: z.string().min(1).optional(),
  region: z
    .object({
      x: z.number().int(),
      y: z.number().int(),
      width: z.number().int().min(1),
      height: z.number().int().min(1),
    })
    .optional(),
});

export const pointerInputSchema = z.object({
  action: z.enum(POINTER_ACTIONS),
  x: z.number(),
  y: z.number(),
  toX: z.number().optional(),
  toY: z.number().optional(),
  direction: z.enum(SCROLL_DIRECTIONS).optional(),
  amount: z.number().int().min(1).max(50).optional().default(3),
  screenshotId: z.string().min(1).optional(),
  coordinateSpace: z.enum(["screenshot", "screen"]).optional().default("screenshot"),
});

export const statusInputSchema = z.object({});

export type ListWindowsInput = z.infer<typeof listWindowsInputSchema>;
export type ReadTreeInput = z.infer<typeof readTreeInputSchema>;
export type FindElementsInput = z.infer<typeof findElementsInputSchema>;
export type ReadElementInput = z.infer<typeof readElementInputSchema>;
export type ActInput = z.infer<typeof actInputSchema>;
export type TypeTextInput = z.infer<typeof typeTextInputSchema>;
export type PressKeysInput = z.infer<typeof pressKeysInputSchema>;
export type OpenInput = z.infer<typeof openInputSchema>;
export type FindAppInput = z.infer<typeof findAppInputSchema>;
export type FocusWindowInput = z.infer<typeof focusWindowInputSchema>;
export type WaitForInput = z.infer<typeof waitForInputSchema>;
export type ScreenshotInput = z.infer<typeof screenshotInputSchema>;
export type PointerInput = z.infer<typeof pointerInputSchema>;
export type StatusInput = z.infer<typeof statusInputSchema>;
