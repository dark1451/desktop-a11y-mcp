import { appendFile, mkdir, readdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface ActionLogEntry {
  timestamp: string;
  tool: string;
  target?: string;
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  durationMs: number;
  screenshotId?: string;
}

export interface ActionLoggerOptions {
  logDir?: string;
  retentionDays?: number;
  now?: () => Date;
}

export function resolveDefaultLogDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    return path.join(base, "desktop-control-mcp", "logs");
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "desktop-control-mcp", "logs");
  }
  const xdg = env.XDG_DATA_HOME || path.join(homeDir, ".local", "share");
  return path.join(xdg, "desktop-control-mcp", "logs");
}

function formatDateKey(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const LOG_FILE_PATTERN = /^actions-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export class ActionLogger {
  readonly logDir: string;
  readonly retentionDays: number;
  private readonly now: () => Date;
  private prunedDateKey: string | null = null;

  constructor(options: ActionLoggerOptions = {}) {
    this.logDir = options.logDir ?? resolveDefaultLogDir();
    this.retentionDays = options.retentionDays ?? 7;
    this.now = options.now ?? (() => new Date());
  }

  async log(entry: ActionLogEntry): Promise<void> {
    try {
      const current = this.now();
      const dateKey = formatDateKey(current);
      await mkdir(this.logDir, { recursive: true });
      const filePath = path.join(this.logDir, `actions-${dateKey}.jsonl`);
      await appendFile(filePath, `${JSON.stringify(entry)}\n`, "utf8");
      if (this.prunedDateKey !== dateKey) {
        this.prunedDateKey = dateKey;
        await this.pruneExpired(current);
      }
    } catch {
      // Action logging must never break tool execution.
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
