import type { ElementAction, ErrorCode, ToolFailure, ToolResponse } from "./types.js";

export interface FailureOptions {
  hint?: string;
  supportedActions?: ElementAction[];
  visionFallbackAvailable?: boolean;
  settingsLocation?: string;
}

export function createFailure(
  code: ErrorCode,
  message: string,
  options: FailureOptions = {},
): ToolFailure {
  const failure: ToolFailure = { code, message };
  if (options.hint !== undefined) failure.hint = options.hint;
  if (options.supportedActions !== undefined) failure.supportedActions = options.supportedActions;
  if (options.visionFallbackAvailable !== undefined) {
    failure.visionFallbackAvailable = options.visionFallbackAvailable;
  }
  if (options.settingsLocation !== undefined) failure.settingsLocation = options.settingsLocation;
  return failure;
}

export function ok<T>(data: T): ToolResponse<T> {
  return { ok: true, data };
}

export function fail(
  code: ErrorCode,
  message: string,
  options: FailureOptions = {},
): { ok: false; error: ToolFailure } {
  return { ok: false, error: createFailure(code, message, options) };
}

export class DesktopToolError extends Error {
  readonly failure: ToolFailure;

  constructor(failure: ToolFailure) {
    super(failure.message);
    this.name = "DesktopToolError";
    this.failure = failure;
  }
}
