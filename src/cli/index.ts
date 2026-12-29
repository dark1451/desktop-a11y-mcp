#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createDesktopEngine } from "../engine/desktop-engine.js";
import { type LogLevel, resolveLogLevel } from "../logging/action-logger.js";
import { createDesktopMcpServer } from "../mcp/server.js";

function readPackageVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, "../../package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return parsed.version ?? "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function parseArgs(argv: string[]): {
  help: boolean;
  version: boolean;
  logDir?: string;
  logLevel?: string;
} {
  let help = false;
  let version = false;
  let logDir: string | undefined;
  let logLevel: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "-v" || arg === "--version") {
      version = true;
    } else if (arg === "--log-level") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        logLevel = next;
        i += 1;
      }
    } else if (arg?.startsWith("--log-level=")) {
      logLevel = arg.slice("--log-level=".length);
    } else if (arg === "--log-dir") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        logDir = next;
        i += 1;
      }
    }
  }

  return {
    help,
    version,
    ...(logDir !== undefined ? { logDir } : {}),
    ...(logLevel !== undefined ? { logLevel } : {}),
  };
}

async function main(): Promise<void> {
  const pkgVersion = readPackageVersion();
  const args = parseArgs(process.argv.slice(2));

  if (args.version) {
    process.stdout.write(`${pkgVersion}\n`);
    return;
  }

  if (args.help) {
    process.stdout.write(
      [
        `desktop-a11y ${pkgVersion} — Accessibility-first desktop control stdio MCP server`,
        "",
        "Usage: desktop-a11y [options]",
        "",
        "Options:",
        "  --log-dir <dir>   Override action log directory (default: per-user app data dir)",
        "  --log-level <lvl> Action log level: info (default) or debug (logs full tool arguments",
        "                    and results except image data). Overrides DESKTOP_A11Y_LOG_LEVEL.",
        "  -v, --version     Print version",
        "  -h, --help        Print this help",
        "",
      ].join("\n"),
    );
    return;
  }

  const logLevel: LogLevel = resolveLogLevel(args.logLevel);
  const engine = createDesktopEngine({
    loggerOptions: {
      ...(args.logDir ? { logDir: args.logDir } : {}),
      logLevel,
      version: pkgVersion,
    },
  });
  const server = createDesktopMcpServer(engine, {
    name: "desktop-a11y-mcp",
    version: pkgVersion,
  });

  const transport = new StdioServerTransport();
  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.close();
    } catch {
      // ignore close errors
    }
    try {
      await engine.dispose();
    } catch {
      // ignore dispose errors
    }
  };

  process.on("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });
  transport.onclose = () => {
    void shutdown();
  };

  await server.connect(transport);
}

main().catch((err) => {
  const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`[desktop-a11y] fatal startup error: ${message}\n`);
  process.exit(1);
});
