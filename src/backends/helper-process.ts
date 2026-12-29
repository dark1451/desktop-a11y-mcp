import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createFailure, DesktopToolError } from "../model/errors.js";
import type { ErrorCode } from "../model/types.js";

const execFileAsync = promisify(execFile);

export interface HelperRpcResponse<T = unknown> {
  id: number;
  ok: boolean;
  data?: T;
  error?: {
    code?: string;
    message?: string;
    hint?: string;
    settingsLocation?: string;
  };
}

export interface HelperCompileSpec {
  cacheKeyPrefix: string;
  sourcePath: string;
  binaryExtension: string;
  compile: (sourcePath: string, outputPath: string) => Promise<{ command: string; args: string[] }>;
}

const VALID_ERROR_CODES = new Set<ErrorCode>([
  "INVALID_INPUT",
  "ELEMENT_NOT_FOUND",
  "ELEMENT_STALE",
  "WINDOW_NOT_FOUND",
  "ACTION_NOT_SUPPORTED",
  "ELEMENT_DISABLED",
  "PERMISSION_DENIED",
  "ELEVATED_TARGET",
  "SCREENSHOT_NOT_FOUND",
  "COORDINATE_OUT_OF_RANGE",
  "UNSUPPORTED_PLATFORM",
  "BACKEND_UNAVAILABLE",
  "ACTION_FAILED",
]);

export function resolveHelperCacheDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    return path.join(base, "desktop-control-mcp", "cache");
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Caches", "desktop-control-mcp");
  }
  const xdg = env.XDG_CACHE_HOME || path.join(homeDir, ".cache");
  return path.join(xdg, "desktop-control-mcp");
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function ensureCompiledHelper(spec: HelperCompileSpec): Promise<string> {
  const sourceBytes = await readFile(spec.sourcePath);
  const hash = createHash("sha256").update(sourceBytes).digest("hex").slice(0, 16);
  const cacheDir = resolveHelperCacheDir();
  await mkdir(cacheDir, { recursive: true });
  const outputPath = path.join(cacheDir, `${spec.cacheKeyPrefix}-${hash}${spec.binaryExtension}`);

  if (await fileExists(outputPath)) {
    return outputPath;
  }

  const { command, args } = await spec.compile(spec.sourcePath, outputPath);
  try {
    await execFileAsync(command, args, { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
  } catch (err) {
    const detail =
      err instanceof Error
        ? `${err.message}${"stderr" in err && typeof err.stderr === "string" && err.stderr ? `\n${err.stderr}` : ""}`
        : String(err);
    throw new DesktopToolError(
      createFailure(
        "BACKEND_UNAVAILABLE",
        `Failed to compile native helper with ${command}: ${detail.trim()}`,
      ),
    );
  }

  return outputPath;
}

export class NdjsonHelperClient {
  private readonly spec: HelperCompileSpec;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(spec: HelperCompileSpec) {
    this.spec = spec;
  }

  private async ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = (async () => {
      const binPath = await ensureCompiledHelper(this.spec);
      const proc = spawn(binPath, [], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.proc = proc;
      this.buffer = "";

      proc.stdout.on("data", (chunk: Buffer) => {
        this.buffer += chunk.toString("utf8");
        const lines = this.buffer.split(/\r?\n/);
        this.buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let msg: HelperRpcResponse;
          try {
            msg = JSON.parse(trimmed) as HelperRpcResponse;
          } catch {
            continue;
          }
          const entry = this.pending.get(msg.id);
          if (!entry) continue;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) {
            entry.resolve(msg.data);
          } else {
            const rawCode = msg.error?.code as ErrorCode | undefined;
            const code: ErrorCode =
              rawCode && VALID_ERROR_CODES.has(rawCode) ? rawCode : "ACTION_FAILED";
            entry.reject(
              new DesktopToolError(
                createFailure(code, msg.error?.message ?? "Native helper returned an error.", {
                  hint: msg.error?.hint,
                  settingsLocation: msg.error?.settingsLocation,
                  visionFallbackAvailable: code !== "PERMISSION_DENIED",
                }),
              ),
            );
          }
        }
      });

      proc.on("exit", (code) => {
        this.proc = null;
        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(
            new DesktopToolError(
              createFailure(
                "BACKEND_UNAVAILABLE",
                `Native helper exited unexpectedly (code ${code ?? "null"}).`,
              ),
            ),
          );
          this.pending.delete(id);
        }
      });

      proc.on("error", (err) => {
        this.proc = null;
        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(
            new DesktopToolError(
              createFailure("BACKEND_UNAVAILABLE", `Native helper process error: ${err.message}`),
            ),
          );
          this.pending.delete(id);
        }
      });
    })();

    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async call<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<T> {
    await this.ensureStarted();
    const proc = this.proc;
    if (!proc || proc.killed || proc.exitCode !== null) {
      throw new DesktopToolError(
        createFailure("BACKEND_UNAVAILABLE", "Native helper process is not running."),
      );
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new DesktopToolError(
            createFailure(
              "ACTION_FAILED",
              `Native helper timed out on "${method}" after ${timeoutMs}ms.`,
            ),
          ),
        );
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      const payload = `${JSON.stringify({ id, method, params })}\n`;
      proc.stdin.write(payload, "utf8", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(
            new DesktopToolError(
              createFailure(
                "BACKEND_UNAVAILABLE",
                `Failed to write to native helper: ${err.message}`,
              ),
            ),
          );
        }
      });
    });
  }

  async dispose(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    if (proc && !proc.killed && proc.exitCode === null) {
      try {
        proc.stdin.end();
      } catch {
        // ignore
      }
      proc.kill();
    }
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(
        new DesktopToolError(
          createFailure(
            "BACKEND_UNAVAILABLE",
            "Native helper was disposed while request was in flight.",
          ),
        ),
      );
      this.pending.delete(id);
    }
  }
}
