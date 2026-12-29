import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopBackend } from "../backends/types.js";
import {
  type AppCatalogEntry,
  matchScore,
  type ProcessSnapshotEntry,
  rankApps,
} from "../discovery/app-discovery.js";
import { resolveLaunchNames } from "../discovery/launch-target.js";
import { createDesktopEngine } from "../engine/desktop-engine.js";
import type { WindowInfo } from "../model/types.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function tempLogDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "da11y-discovery-"));
  tempDirs.push(dir);
  return dir;
}

function win(windowId: string, appName: string, title: string): WindowInfo {
  return {
    windowId,
    appName,
    pid: 1,
    title,
    isFocused: false,
    isMinimized: false,
    bounds: { x: 0, y: 0, width: 10, height: 10 },
  };
}

/** Minimal backend whose window list changes when open is called. */
function launchBackend(onOpen: (windows: WindowInfo[]) => WindowInfo[]) {
  let windows: WindowInfo[] = [win("w-existing", "Other", "Other window")];
  const opened: string[] = [];
  const backend = {
    name: "mock",
    platform: "win32",
    async listWindows() {
      return windows;
    },
    async open(target: string) {
      opened.push(target);
      windows = onOpen(windows);
      return { target, launched: true };
    },
    async dispose() {},
  } as unknown as DesktopBackend;
  return { backend, opened };
}

const catalog: AppCatalogEntry[] = [
  {
    name: "메모장",
    launchTarget: "C:\\Start\\메모장.lnk",
    kind: "shortcut",
    source: "start_menu",
    shortcutTarget: "C:\\Windows\\notepad.exe",
  },
  {
    name: "Notepad",
    launchTarget: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
    kind: "packaged_app",
    source: "apps_folder",
    appUserModelId: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
  },
  {
    name: "Launcher",
    launchTarget: "C:\\Start\\Launcher.lnk",
    kind: "shortcut",
    source: "start_menu",
    shortcutTarget: "C:\\Launcher\\Launcher.exe",
    arguments: "--home",
  },
  {
    name: "launcherproto",
    launchTarget: "launcherproto:",
    kind: "protocol",
    source: "url_protocol",
    protocol: "launcherproto",
    handler: "C:\\Launcher\\Launcher.exe",
  },
  {
    name: "Game Title",
    launchTarget: "C:\\Start\\Game Title.url",
    kind: "url_shortcut",
    source: "start_menu",
    shortcutTarget: "https://example.com/game",
  },
  {
    name: "Game Title",
    launchTarget: "D:\\games\\game\\patcher.exe",
    kind: "installed_program",
    source: "uninstall_registry",
    shortcutTarget: "D:\\games\\game\\patcher.exe",
  },
  {
    name: "Lonely Tool",
    launchTarget: "D:\\tools\\lonely.exe",
    kind: "installed_program",
    source: "uninstall_registry",
  },
];

describe("app discovery matching", () => {
  it("matches case- and space-insensitively, including Korean", () => {
    expect(matchScore("메모 장", "메모장")).toBe(3);
    expect(matchScore("NOTE PAD", "Notepad")).toBe(3);
    expect(matchScore("note", "Notepad")).toBe(2);
    expect(matchScore("pad", "Notepad")).toBe(1);
    expect(matchScore("calc", "Notepad")).toBe(0);
  });

  it("prefers shortcuts over raw executables and flags installed programs", () => {
    const { apps } = rankApps(catalog, "game title", 10);
    expect(apps.map((a) => a.kind)).toEqual(["url_shortcut", "installed_program"]);
    expect(apps[0]?.preferred).toBe(true);
    expect(apps[1]?.preferred).toBe(false);
    expect(apps[1]?.hasShortcut).toBe(true);
    const lonely = rankApps(catalog, "lonely", 10).apps;
    expect(lonely[0]?.hasShortcut).toBe(false);
  });

  it("adds protocols handled by the executable of a matched shortcut", () => {
    const { apps } = rankApps(catalog, "launcher", 10);
    const proto = apps.find((a) => a.kind === "protocol");
    expect(proto?.protocol).toBe("launcherproto");
    expect(proto?.handler).toBe("C:\\Launcher\\Launcher.exe");
    expect(apps[0]?.arguments).toBe("--home");
  });

  it("respects maxResults", () => {
    const res = rankApps(catalog, "e", 1);
    expect(res.apps).toHaveLength(1);
    expect(res.truncated).toBe(true);
  });
});

describe("find_app and open verification", () => {
  it("find_app returns ranked catalog entries", async () => {
    const { backend } = launchBackend((w) => w);
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      appCatalog: async () => catalog,
    });
    const res = await engine.findApp({ query: "메모장" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.apps[0]?.launchTarget).toBe("C:\\Start\\메모장.lnk");
    }
    const bad = await engine.findApp({ query: "" });
    expect(bad.ok).toBe(false);
  });

  it("open reports appeared when a new window shows up", async () => {
    const { backend } = launchBackend((w) => [...w, win("w-new", "Notepad", "Untitled")]);
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      processSnapshot: async () => [],
      openPollIntervalMs: 5,
    });
    const res = await engine.open({ target: "notepad", verifyTimeoutMs: 500 });
    expect(res.ok && res.data.status).toBe("appeared");
    expect(res.ok && res.data.verified).toBe(true);
    expect(res.ok && res.data.newWindows?.[0]?.windowId).toBe("w-new");
  });

  it("open reports appeared when only a new process shows up", async () => {
    const { backend } = launchBackend((w) => w);
    let calls = 0;
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      processSnapshot: async (): Promise<ProcessSnapshotEntry[]> => {
        calls += 1;
        return calls === 1
          ? [{ pid: 1, name: "a.exe" }]
          : [
              { pid: 1, name: "a.exe" },
              { pid: 2, name: "b.exe" },
            ];
      },
      openPollIntervalMs: 5,
    });
    const res = await engine.open({ target: "b", verifyTimeoutMs: 500 });
    expect(res.ok && res.data.status).toBe("appeared");
    expect(res.ok && res.data.newProcesses).toEqual([{ pid: 2, name: "b.exe" }]);
  });

  it("open reports not_observed instead of plain success when nothing appears", async () => {
    const { backend } = launchBackend((w) => w);
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      processSnapshot: async () => [],
      openPollIntervalMs: 5,
    });
    const res = await engine.open({ target: "D:\\games\\game\\patcher.exe", verifyTimeoutMs: 30 });
    expect(res.ok && res.data.launched).toBe(true);
    expect(res.ok && res.data.status).toBe("not_observed");
    expect(res.ok && res.data.verified).toBe(false);
    expect(res.ok && res.data.hint).toContain("find_app");
  });

  it("open reports already_running when a matching window was already open", async () => {
    const { backend } = launchBackend((w) => w);
    backend.listWindows = async () => [win("w-np", "Notepad", "Untitled - Notepad")];
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      processSnapshot: async () => [],
      openPollIntervalMs: 5,
    });
    const res = await engine.open({ target: "notepad", verifyTimeoutMs: 30 });
    expect(res.ok && res.data.status).toBe("already_running");
  });

  it("open reports handed_off for URL and protocol targets", async () => {
    const { backend } = launchBackend((w) => w);
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      processSnapshot: async () => [],
      openPollIntervalMs: 5,
    });
    const res = await engine.open({ target: "https://example.com", verifyTimeoutMs: 20 });
    expect(res.ok && res.data.status).toBe("handed_off");
    const proto = await engine.open({ target: "someproto://run", verifyTimeoutMs: 20 });
    expect(proto.ok && proto.data.status).toBe("handed_off");
    const drive = await engine.open({ target: "C:\\Windows\\notepad.exe", verifyTimeoutMs: 20 });
    expect(drive.ok && drive.data.status).toBe("not_observed");
  });

  it("open skips verification when verifyTimeoutMs is 0", async () => {
    const { backend } = launchBackend((w) => w);
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      processSnapshot: async () => {
        throw new Error("should not be called");
      },
    });
    const res = await engine.open({ target: "notepad", verifyTimeoutMs: 0 });
    expect(res.ok && res.data.status).toBe("unverified");
  });
});

describe("resolved existing applications", () => {
  async function check(
    target: string,
    window: WindowInfo,
    names: string[],
  ): Promise<string | undefined> {
    const { backend } = launchBackend(() => [window]);
    backend.listWindows = async () => [window];
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      processSnapshot: async () => [{ pid: 1, name: window.appName + ".exe" }],
      resolveLaunchNames: async () => names,
      openPollIntervalMs: 5,
    });
    const res = await engine.open({ target, verifyTimeoutMs: 20 });
    await engine.dispose();
    return res.ok ? res.data.status : undefined;
  }

  it.each([
    ["C:\\Apps\\Editor\\Uninstall.lnk", "Editor"],
    ["D:\\tools\\EditorPlus\\patcher.exe", "Editor"],
    ["shell:AppsFolder\\Vendor.EditorTools_abc!App", "Editor"],
  ])("does not treat an unrelated substring as already running: %s", async (target, app) => {
    expect(await check(target, win("w", app, "Existing window"), [])).toBe("not_observed");
  });

  it("matches a localized shortcut to its resolved executable", async () => {
    expect(await check("C:\\Start\\메모장.lnk", win("w", "Notepad", "문서"), ["Notepad"])).toBe(
      "already_running",
    );
  });

  it("matches a packaged app to its manifest executable", async () => {
    expect(
      await check(
        "shell:AppsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
        win("w", "CalculatorApp", "계산기"),
        ["계산기", "CalculatorApp"],
      ),
    ).toBe("already_running");
  });

  it("matches a macOS bundle to its localized application name", async () => {
    expect(
      await check("/System/Applications/TextEdit.app", win("w", "텍스트 편집기", "문서"), [
        "TextEdit",
        "텍스트 편집기",
      ]),
    ).toBe("already_running");
  });

  it("does not match a resolved app against a different process", async () => {
    expect(
      await check("C:\\Start\\Browser Tools.lnk", win("w", "Browser", "Existing window"), [
        "BrowserTools",
      ]),
    ).toBe("not_observed");
  });
});

describe("Windows launch target resolution", () => {
  it("resolves a Windows shortcut through the supplied runner", async () => {
    const dir = await tempLogDir();
    const link = path.join(dir, "Editor.lnk");
    await writeFile(link, "");
    let script = "";
    const names = await resolveLaunchNames(link, "win32", async (_command, args) => {
      script = Buffer.from(args[args.length - 1] ?? "", "base64").toString("utf16le");
      return { stdout: '["C:\\\\Apps\\\\Editor.exe"]', stderr: "" };
    });
    expect(names).toEqual(["Editor"]);
    expect(script).toContain("$l.Arguments");
    expect(script).toContain("explorer.exe");
  });

  it("returns no names when resolving an AppsFolder entry fails", async () => {
    const names = await resolveLaunchNames("shell:AppsFolder\\Unknown", "win32", async () => {
      throw new Error("unavailable");
    });
    expect(names).toEqual([]);
  });
});

describe("related launch activity", () => {
  it("ignores unrelated processes when the requested app is already running", async () => {
    const existing = win("w", "TextEdit", "Document");
    const { backend } = launchBackend(() => [existing]);
    backend.listWindows = async () => [existing];
    let calls = 0;
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      processSnapshot: async () =>
        ++calls === 1
          ? [{ pid: 1, name: "TextEdit" }]
          : [
              { pid: 1, name: "TextEdit" },
              { pid: 2, name: "background-helper" },
            ],
      resolveLaunchNames: async () => ["TextEdit"],
      openPollIntervalMs: 5,
    });
    const res = await engine.open({
      target: "/System/Applications/TextEdit.app",
      verifyTimeoutMs: 20,
    });
    await engine.dispose();
    expect(res.ok && res.data.status).toBe("already_running");
    expect(res.ok && res.data.verified).toBe(false);
  });

  it("does not verify a launch from an unrelated new window or process", async () => {
    const { backend } = launchBackend((w) => [...w, { ...win("new", "Other", "Other"), pid: 3 }]);
    let calls = 0;
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      processSnapshot: async () => (++calls === 1 ? [] : [{ pid: 2, name: "background-helper" }]),
      resolveLaunchNames: async () => ["Editor"],
      openPollIntervalMs: 5,
    });
    const res = await engine.open({ target: "C:\\Start\\편집기.lnk", verifyTimeoutMs: 20 });
    await engine.dispose();
    expect(res.ok && res.data.status).toBe("unverified");
    expect(res.ok && res.data.verified).toBe(false);
  });

  it("verifies a new process resolved from a localized shortcut", async () => {
    const { backend } = launchBackend((w) => w);
    let calls = 0;
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      processSnapshot: async () =>
        ++calls === 1
          ? []
          : [
              { pid: 2, name: "background-helper" },
              { pid: 3, name: "Editor.exe" },
            ],
      resolveLaunchNames: async () => ["Editor"],
      openPollIntervalMs: 5,
    });
    const res = await engine.open({ target: "C:\\Start\\편집기.lnk", verifyTimeoutMs: 100 });
    await engine.dispose();
    expect(res.ok && res.data.status).toBe("appeared");
    expect(res.ok && res.data.verified).toBe(true);
    expect(res.ok && res.data.newProcesses).toEqual([{ pid: 3, name: "Editor.exe" }]);
  });
});

describe("launched process identity", () => {
  it("verifies a newly launched process by the identifier returned by the OS", async () => {
    const { backend } = launchBackend((w) => w);
    backend.open = async (target: string) => ({
      target,
      launched: true,
      status: "unverified",
      verified: false,
      launchedPid: 7,
    });
    let calls = 0;
    const engine = createDesktopEngine({
      backend,
      loggerOptions: { logDir: await tempLogDir() },
      processSnapshot: async () =>
        ++calls === 1
          ? []
          : [
              { pid: 6, name: "unrelated.exe" },
              { pid: 7, name: "DifferentName.exe" },
            ],
      openPollIntervalMs: 5,
    });
    const res = await engine.open({ target: "C:\\Tools\\starter.exe", verifyTimeoutMs: 100 });
    await engine.dispose();
    expect(res.ok && res.data.status).toBe("appeared");
    expect(res.ok && res.data.newProcesses).toEqual([{ pid: 7, name: "DifferentName.exe" }]);
    expect(res.ok && "launchedPid" in res.data).toBe(false);
  });
});
