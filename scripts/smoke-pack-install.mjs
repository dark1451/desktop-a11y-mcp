import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = mkdtempSync(path.join(os.tmpdir(), "dcm-pack-smoke-"));
try {
  const packOut = execSync(`npm pack --pack-destination "${tmp}" --json`, { encoding: "utf8" });
  const parsed = JSON.parse(packOut);
  const pkg = Array.isArray(parsed) ? parsed[0] : parsed;
  const tgz = path.join(tmp, pkg.filename);

  const installDir = path.join(tmp, "install");
  execSync(`npm init -y`, { cwd: tmp, stdio: "ignore" });
  execSync(`npm install --prefix "${installDir}" "${tgz}"`, { stdio: "pipe" });

  const binName = process.platform === "win32" ? "desktop-control.cmd" : "desktop-control";
  const binPath = path.join(installDir, "node_modules", ".bin", binName);
  const ver = execSync(`"${binPath}" --version`, { encoding: "utf8" }).trim();
  if (!ver) {
    throw new Error("desktop-control --version returned empty output");
  }
  console.log(`pack:smoke passed (version=${ver})`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
