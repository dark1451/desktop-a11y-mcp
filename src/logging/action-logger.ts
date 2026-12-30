import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type LogLevel = "info" | "debug";

export interface MaskedText {
  length: number;
  preview: string;
}

export interface ActionLogEntry {
  timestamp: string;
  tool: string;
  target?: string;
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  durationMs: number;
  screenshotId?: string;
  /** Input method actually used, e.g. set_value, selected_text, accessibility, keyboard. */
  method?: string;
  /** True when the preferred method was unavailable and another one was used. */
  fallback?: boolean;
  verification?: {
    verified: boolean;
    matched?: boolean;
    expectedLength?: number;
    actualLength?: number;
  };
  /** Masked summary of text arguments (type_text text, act set_value value). */
  text?: Record<string, MaskedText>;
  /**
   * Tool-specific diagnostic fields (pointer coordinate mapping, screenshot
   * dimensions, tree element counts, pressed keys). Never contains image data
   * or unmasked text input.
   */
  details?: Record<string, unknown>;
  /** Debug level only: full tool arguments with image data removed. */
  args?: unknown;
  /** Debug level only: full tool result with image data removed. */
  result?: unknown;
}

export interface HelperLogEvent {
  event:
    | "helper_compile_start"
    | "helper_compile_end"
    | "helper_process_start"
    | "helper_process_exit"
    | "helper_process_error"
    | "helper_stderr"
    | "helper_restart"
    | "helper_timeout";
  helper?: string;
  durationMs?: number;
  cacheHit?: boolean;
  pid?: number;
  exitCode?: number | null;
  signal?: string | null;
  expected?: boolean;
  method?: string;
  timeoutMs?: number;
  message?: string;
  ok?: boolean;
}

export interface ActionLoggerOptions {
  logDir?: string;
  retentionDays?: number;
  now?: () => Date;
  logLevel?: LogLevel;
  sessionId?: string;
  version?: string;
}

export function resolveLogLevel(explicit?: string, env: NodeJS.ProcessEnv = process.env): LogLevel {
  const raw = (explicit ?? env.DESKTOP_A11Y_LOG_LEVEL ?? "").trim().toLowerCase();
  return raw === "debug" ? "debug" : "info";
}

export function resolveDefaultLogDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    return path.join(base, "desktop-a11y-mcp", "logs");
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "desktop-a11y-mcp", "logs");
  }
  const rawXdg = env.XDG_DATA_HOME?.trim();
  const xdg =
    rawXdg && path.posix.isAbsolute(rawXdg) ? rawXdg : path.posix.join(homeDir, ".local", "share");
  return path.posix.join(xdg, "desktop-a11y-mcp", "logs");
}

/**
 * Returns the character length and a fully masked preview. No character of the
 * original text is revealed, because a typed value could be a password.
 */
export function maskText(text: string): MaskedText {
  const length = [...text].length;
  return { length, preview: length === 0 ? "" : "***" };
}

const IMAGE_KEYS = new Set(["base64Png", "base64", "imageData", "data64"]);

/** Deep-copies a value, replacing image payloads with a size marker. */
export function stripImageData(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => stripImageData(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (IMAGE_KEYS.has(k) && typeof v === "string") {
      out[k] = `[image data omitted: ${v.length} chars]`;
    } else {
      out[k] = stripImageData(v, depth + 1);
    }
  }
  return out;
}

function formatDateKey(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const LOG_FILE_PATTERN = /^actions-(\d{4}-\d{2}-\d{2})\.jsonl$/;

const MAX_STDERR_LINE = 500;

export class ActionLogger {
  readonly logDir: string;
  readonly retentionDays: number;
  readonly sessionId: string;
  readonly logLevel: LogLevel;
  readonly version: string;
  private readonly now: () => Date;
  private prunedDateKey: string | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: ActionLoggerOptions = {}) {
    this.logDir = options.logDir ?? resolveDefaultLogDir();
    this.retentionDays = options.retentionDays ?? 7;
    this.now = options.now ?? (() => new Date());
    this.sessionId = options.sessionId ?? randomUUID();
    this.logLevel = options.logLevel ?? resolveLogLevel();
    this.version = options.version ?? "unknown";
  }

  get debug(): boolean {
    return this.logLevel === "debug";
  }

  private common(): Record<string, unknown> {
    return {
      sessionId: this.sessionId,
      version: this.version,
      platform: process.platform,
      os: `${os.type()} ${os.release()}`,
    };
  }

  private write(record: Record<string, unknown>): Promise<void> {
    const run = async () => {
      try {
        const current = this.now();
        const dateKey = formatDateKey(current);
        await mkdir(this.logDir, { recursive: true });
        const filePath = path.join(this.logDir, `actions-${dateKey}.jsonl`);
        await appendFile(filePath, `${JSON.stringify(record)}\n`, "utf8");
        if (this.prunedDateKey !== dateKey) {
          this.prunedDateKey = dateKey;
          await this.pruneExpired(current);
        }
      } catch {
        // Action logging must never break tool execution.
      }
    };
    this.queue = this.queue.then(run, run);
    return this.queue;
  }

  async log(entry: ActionLogEntry): Promise<void> {
    try {
      const record: Record<string, unknown> = {
        timestamp: entry.timestamp,
        kind: "tool",
        ...this.common(),
      };
      for (const [k, v] of Object.entries(entry)) {
        if (k === "timestamp" || v === undefined) continue;
        if ((k === "args" || k === "result") && !this.debug) continue;
        record[k] = k === "args" || k === "result" ? stripImageData(v) : v;
      }
      await this.write(record);
    } catch {
      // Action logging must never break tool execution.
    }
  }

  async logHelper(event: HelperLogEvent): Promise<void> {
    try {
      const record: Record<string, unknown> = {
        timestamp: this.now().toISOString(),
        kind: "helper",
        ...this.common(),
      };
      for (const [k, v] of Object.entries(event)) {
        if (v === undefined) continue;
        record[k] =
          k === "message" && typeof v === "string" && v.length > MAX_STDERR_LINE
            ? `${v.slice(0, MAX_STDERR_LINE)}…`
            : v;
      }
      await this.write(record);
    } catch {
      // never throw
    }
  }

  async pruneExpired(referenceDate: Date = this.now()): Promise<number> {
    let deleted = 0;
    try {
      const entries = await readdir(this.logDir);
      const cutoffMs = referenceDate.getTime() - this.retentionDays * 24 * 60 * 60 * 1000;
      for (const name of entries) {
        const match = LOG_FILE_PATTERN.exec(name);
        if (!match) continue;
        const fileDateMs = Date.parse(`${match[1]}T23:59:59.999Z`);
        if (Number.isFinite(fileDateMs) && fileDateMs < cutoffMs) {
          await unlink(path.join(this.logDir, name));
          deleted += 1;
        }
      }
    } catch {
      // Ignore prune failures.
    }
    return deleted;
  }
}
