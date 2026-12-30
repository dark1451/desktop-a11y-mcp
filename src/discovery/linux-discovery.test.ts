import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveHelperCacheDir } from "../backends/helper-process.js";
import { resolveDefaultLogDir } from "../logging/action-logger.js";
import {
  collectLinuxCatalog,
  parseDesktopEntry,
  rankApps,
  resolveLinuxApplicationDirs,
  snapshotProcesses,
  splitDesktopExec,
} from "./app-discovery.js";
import { resolveLaunchNames } from "./launch-target.js";

describe("Linux .desktop parsing and discovery", () => {
  it("parses [Desktop Entry] fields and ignores other sections", () => {
    const parsed = parseDesktopEntry(`
# Comment
[Desktop Entry]
Type=Application
Name=Text Editor
Name[ko]=텍스트 편집기
GenericName=Plain Text Editor
Keywords=text;editor;메모;
Exec="/usr/bin/mousepad" --new-window %U
TryExec=mousepad
Path=/tmp
StartupWMClass=mousepad
MimeType=text/plain;x-scheme-handler/myproto;

[Desktop Action new-window]
Name=New Window
Exec=mousepad --new-window
`);
    expect(parsed.type).toBe("Application");
    expect(parsed.name).toBe("Text Editor");
    expect(parsed.localizedNames).toEqual(["텍스트 편집기"]);
    expect(parsed.genericNames).toEqual(["Plain Text Editor"]);
    expect(parsed.keywords).toEqual(["text", "editor", "메모"]);
    expect(parsed.exec).toBe('"/usr/bin/mousepad" --new-window %U');
    expect(parsed.tryExec).toBe("mousepad");
    expect(parsed.workingDirectory).toBe("/tmp");
    expect(parsed.startupWmClass).toBe("mousepad");
    expect(parsed.mimeTypes).toEqual(["text/plain", "x-scheme-handler/myproto"]);
  });

  it("strips desktop Exec field codes and preserves arguments", () => {
    expect(splitDesktopExec('"/opt/My App/app" --flag %U')).toEqual({
      target: "/opt/My App/app",
      args: "--flag",
    });
    expect(splitDesktopExec("myapp --pct 100%% %f")).toEqual({
      target: "myapp",
      args: "--pct 100%",
    });
  });

  it("ignores relative XDG_DATA_HOME, XDG_DATA_DIRS, and XDG_CACHE_HOME", () => {
    const dirs = resolveLinuxApplicationDirs(
      {
        XDG_DATA_HOME: "relative/share",
        XDG_DATA_DIRS: "rel1:/opt/custom/share:rel2",
      },
      "/home/tester",
    );
    expect(dirs).toContain("/home/tester/.local/share/applications");
    expect(dirs).toContain("/opt/custom/share/applications");
    expect(dirs).toContain("/home/tester/.local/share/flatpak/exports/share/applications");
    expect(dirs).toContain("/var/lib/flatpak/exports/share/applications");
    expect(dirs).toContain("/var/lib/snapd/desktop/applications");
    expect(dirs.some((d) => d.startsWith("rel"))).toBe(false);

    expect(
      resolveHelperCacheDir("linux", { XDG_CACHE_HOME: "relative/cache" }, "/home/tester"),
    ).toBe("/home/tester/.cache/desktop-a11y-mcp");
    expect(resolveDefaultLogDir("linux", { XDG_DATA_HOME: "relative/data" }, "/home/tester")).toBe(
      "/home/tester/.local/share/desktop-a11y-mcp/logs",
    );
  });

  it.skipIf(process.platform === "win32")(
    "collects .desktop apps, honors overrides, filters Hidden/NoDisplay/TryExec, and extracts protocols",
    async () => {
      const tmp = await mkdtemp(path.join(os.tmpdir(), "da11y-linux-disc-"));
      try {
        const userShare = path.join(tmp, "user-share");
        const sysShare = path.join(tmp, "sys-share");
        await mkdir(path.join(userShare, "applications"), { recursive: true });
        await mkdir(path.join(sysShare, "applications"), { recursive: true });

        // User override for editor.desktop
        await writeFile(
          path.join(userShare, "applications", "editor.desktop"),
          `[Desktop Entry]
Type=Application
Name=My Editor
Name[ko]=내 편집기
Keywords=notes;memo;
Exec=/bin/sh -c true %f
MimeType=x-scheme-handler/myedit;
`,
        );
        // Lower-priority system editor.desktop (should be overridden by userShare)
        await writeFile(
          path.join(sysShare, "applications", "editor.desktop"),
          `[Desktop Entry]
Type=Application
Name=System Editor
Exec=/bin/sh
`,
        );
        // Hidden / NoDisplay / missing TryExec
        await writeFile(
          path.join(sysShare, "applications", "hidden.desktop"),
          `[Desktop Entry]
Type=Application
Name=Hidden App
Hidden=true
Exec=/bin/sh
`,
        );
        await writeFile(
          path.join(sysShare, "applications", "nodisplay.desktop"),
          `[Desktop Entry]
Type=Application
Name=NoDisplay App
NoDisplay=true
Exec=/bin/sh
`,
        );
        await writeFile(
          path.join(sysShare, "applications", "missing-tryexec.desktop"),
          `[Desktop Entry]
Type=Application
Name=Missing Binary App
TryExec=/nonexistent/path/to/binary-xyz
Exec=/nonexistent/path/to/binary-xyz
`,
        );

        const catalog = await collectLinuxCatalog(
          { XDG_DATA_HOME: userShare, XDG_DATA_DIRS: sysShare, PATH: "/usr/bin:/bin" },
          tmp,
        );
        const editorEntries = catalog.filter((e) => e.location?.endsWith("editor.desktop"));
        expect(editorEntries).toHaveLength(1);
        expect(editorEntries[0]?.name).toBe("My Editor");

        const koRanked = rankApps(catalog, "내 편집기", 5);
        expect(
          koRanked.apps.some(
            (a) => a.name === "내 편집기" && a.launchTarget.endsWith("editor.desktop"),
          ),
        ).toBe(true);

        const proto = catalog.find((e) => e.kind === "protocol" && e.protocol === "myedit");
        expect(proto?.launchTarget).toBe("myedit://");
        expect(proto?.handler).toBe("My Editor");

        expect(catalog.some((e) => e.name === "Hidden App")).toBe(false);
        expect(catalog.some((e) => e.name === "NoDisplay App")).toBe(false);
        expect(catalog.some((e) => e.name === "Missing Binary App")).toBe(false);

        const resolved = await resolveLaunchNames(
          path.join(userShare, "applications", "editor.desktop"),
          "linux",
        );
        expect(resolved).toContain("My Editor");
        expect(resolved).toContain("내 편집기");
        expect(resolved).toContain("sh");
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
  );

  it("snapshots Linux processes via /proc", async () => {
    if (process.platform !== "linux") return;
    const procs = await snapshotProcesses("linux");
    expect(procs.some((p) => p.pid === process.pid)).toBe(true);
  });
});
