import { execSync } from "node:child_process";

const out = execSync("npm pack --dry-run --json", { encoding: "utf8" });
const parsed = JSON.parse(out);
const pkg = Array.isArray(parsed) ? parsed[0] : parsed;
const paths = new Set((pkg.files ?? []).map((f) => f.path));

const required = [
  "package.json",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/mcp/index.js",
  "dist/cli/index.js",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "native/windows/DesktopA11yWin.cs",
  "native/macos/DesktopA11yMac.swift",
  "native/linux/DesktopA11yLinux.py",
  "plugin.json",
  ".cursor-plugin/plugin.json",
  ".mcp.json",
];

const missing = required.filter((p) => !paths.has(p));
if (missing.length > 0) {
  console.error("Missing required files in npm pack:", missing);
  process.exit(1);
}

console.log(`pack:check passed (${paths.size} files, ${pkg.size} bytes)`);
