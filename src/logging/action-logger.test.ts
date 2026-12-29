import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ActionLogger, resolveDefaultLogDir } from "./action-logger.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("resolveDefaultLogDir", () => {
  it("resolves per-OS app data directories", () => {
    expect(
      resolveDefaultLogDir(
        "win32",
        { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
        "C:\\Users\\u",
      ),
    ).toContain("desktop-control-mcp");
    expect(resolveDefaultLogDir("darwin", {}, "/Users/theo")).toBe(
      path.join("/Users/theo", "Library", "Application Support", "desktop-control-mcp", "logs"),
    );
  });
});

describe("ActionLogger", () => {
  it("writes JSONL records and prunes logs older than retentionDays", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dcm-log-test-"));
    tempDirs.push(dir);

    await writeFile(path.join(dir, "actions-2026-12-01.jsonl"), "{}\n", "utf8");
    await writeFile(path.join(dir, "actions-2026-12-26.jsonl"), "{}\n", "utf8");

    const fixedNow = new Date("2026-12-29T12:00:00.000Z");
    const logger = new ActionLogger({ logDir: dir, retentionDays: 7, now: () => fixedNow });
    await logger.log({
      timestamp: fixedNow.toISOString(),
      tool: "act",
      target: "press:b1",
      ok: true,
      durationMs: 12,
    });

    const files = (await readdir(dir)).sort();
    expect(files).toEqual(["actions-2026-12-26.jsonl", "actions-2026-12-29.jsonl"]);

    const content = await readFile(path.join(dir, "actions-2026-12-29.jsonl"), "utf8");
    const entry = JSON.parse(content.trim()) as { tool: string; ok: boolean };
    expect(entry.tool).toBe("act");
    expect(entry.ok).toBe(true);
  });
});
