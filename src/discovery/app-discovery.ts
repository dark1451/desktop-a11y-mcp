import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { access, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type AppEntryKind =
  "shortcut" | "url_shortcut" | "packaged_app" | "application" | "protocol" | "installed_program";

export type AppEntrySource =
  | "start_menu"
  | "desktop"
  | "apps_folder"
  | "uninstall_registry"
  | "url_protocol"
  | "applications_folder"
  | "spotlight"
  | "xdg_applications";

/** One launchable entry discovered on the machine, before query matching. */
export interface AppCatalogEntry {
  name: string;
  /** Value that can be passed to the open tool. */
  launchTarget: string;
  kind: AppEntryKind;
  source: AppEntrySource;
  location?: string;
  shortcutTarget?: string;
  arguments?: string;
  workingDirectory?: string;
  appUserModelId?: string;
  protocol?: string;
  handler?: string;
  installLocation?: string;
  /** Other names for the same entry, such as localized display names. Used for matching only. */
  aliases?: string[];
}

export interface ProcessSnapshotEntry {
  pid: number;
  name: string;
}

export type CommandRunner = (
  command: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

export const defaultRunner: CommandRunner = async (command, args) => {
  const res = await execFileAsync(command, args, {
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
    encoding: "utf8",
  });
  return { stdout: res.stdout, stderr: res.stderr };
};

export function normalizeName(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

/** Match quality: 3 exact, 2 prefix, 1 substring, 0 none. Case- and space-insensitive. */
export function matchScore(query: string, candidate: string): number {
  const q = normalizeName(query);
  const c = normalizeName(candidate);
  if (!q || !c) return 0;
  if (c === q) return 3;
  if (c.startsWith(q)) return 2;
  if (c.includes(q)) return 1;
  return 0;
}

const KIND_RANK: Record<AppEntryKind, number> = {
  shortcut: 0,
  packaged_app: 1,
  application: 1,
  url_shortcut: 2,
  protocol: 3,
  installed_program: 4,
};

export interface RankedAppEntry extends AppCatalogEntry {
  preferred: boolean;
  hasShortcut?: boolean;
  /** True when included because its handler is the target of a matched entry. */
  relatedToMatch?: boolean;
  note?: string;
}

function baseNameNoExt(p: string): string {
  const b = p.split(/[\\/]/).pop() ?? p;
  return b.replace(/\.(exe|app|lnk|url|desktop)$/i, "");
}

/**
 * Rank catalog entries for a query. Shortcut-like entries come before raw executables
 * from the installed-program list, and installed programs record whether a shortcut exists.
 */
export function rankApps(
  catalog: AppCatalogEntry[],
  query: string,
  maxResults: number,
): { apps: RankedAppEntry[]; truncated: boolean } {
  const shortcutTargets = new Set<string>();
  const shortcutNames = new Set<string>();
  for (const e of catalog) {
    if (
      e.kind === "shortcut" ||
      e.kind === "url_shortcut" ||
      e.kind === "packaged_app" ||
      (e.kind === "application" && e.source === "apps_folder")
    ) {
      if (e.shortcutTarget) shortcutTargets.add(e.shortcutTarget.toLowerCase());
      shortcutNames.add(normalizeName(e.name));
    }
    if (e.kind === "application") shortcutNames.add(normalizeName(e.name));
  }

  const scored: { entry: RankedAppEntry; score: number }[] = [];
  const seen = new Set<string>();
  for (const e of catalog) {
    const fields = [e.name, ...(e.aliases ?? [])];
    if (e.kind === "protocol" && e.protocol) fields.push(e.protocol);
    if (e.shortcutTarget) fields.push(baseNameNoExt(e.shortcutTarget));
    if (e.kind === "installed_program") fields.push(baseNameNoExt(e.launchTarget));
    if (e.kind === "application" || e.kind === "packaged_app") {
      fields.push(baseNameNoExt(e.launchTarget));
    }
    const score = Math.max(...fields.map((f) => matchScore(query, f)));
    if (score === 0) continue;
    const key = `${normalizeName(e.name)}|${e.kind}|${e.launchTarget.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const entry: RankedAppEntry = { ...e, preferred: e.kind !== "installed_program" };
    if (e.aliases && e.aliases.length > 0) {
      // Report the name that matched the query best (for example a localized display name).
      let best = e.name;
      let bestScore = matchScore(query, e.name);
      for (const alias of e.aliases) {
        const sc = matchScore(query, alias);
        if (sc > bestScore) {
          best = alias;
          bestScore = sc;
        }
      }
      entry.name = best;
    }
    if (e.kind === "installed_program") {
      const has =
        shortcutTargets.has(e.launchTarget.toLowerCase()) ||
        shortcutNames.has(normalizeName(e.name));
      entry.hasShortcut = has;
      entry.note = has
        ? "Raw executable from the installed programs list; a shortcut for this app exists, prefer the shortcut entry."
        : "Raw executable from the installed programs list; no shortcut was found for this app.";
    } else if (e.kind === "url_shortcut") {
      entry.note =
        "Internet shortcut: opening it hands the URL to the registered handler (often a web browser), which may not start the named application.";
    } else if (e.kind === "protocol") {
      entry.note = `Registered URL protocol handled by ${e.handler ?? "an application"}. Opening the scheme hands the request to that handler.`;
    }
    scored.push({ entry, score });
  }

  // Include URL protocols whose handler executable is the target of a matched entry,
  // so a launcher shortcut is accompanied by the protocol that hands requests to it.
  const matchedHandlers = new Set<string>();
  for (const s of scored) {
    for (const v of [s.entry.shortcutTarget, s.entry.launchTarget]) {
      if (v && /\.exe$/i.test(v)) matchedHandlers.add(v.toLowerCase());
    }
  }
  if (matchedHandlers.size > 0) {
    const present = new Set(
      scored.filter((s) => s.entry.kind === "protocol").map((s) => s.entry.protocol),
    );
    for (const e of catalog) {
      if (e.kind !== "protocol" || !e.handler || present.has(e.protocol)) continue;
      if (!matchedHandlers.has(e.handler.toLowerCase())) continue;
      present.add(e.protocol);
      scored.push({
        entry: {
          ...e,
          preferred: true,
          relatedToMatch: true,
          note:
            "Registered URL protocol handled by " +
            (e.handler ?? "an application") +
            ", which is the target of a matched entry. Opening the scheme hands the request to that handler.",
        },
        score: 1,
      });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ka = KIND_RANK[a.entry.kind];
    const kb = KIND_RANK[b.entry.kind];
    if (ka !== kb) return ka - kb;
    return a.entry.name.localeCompare(b.entry.name);
  });
  return {
    apps: scored.slice(0, maxResults).map((s) => s.entry),
    truncated: scored.length > maxResults,
  };
}

const WINDOWS_CATALOG_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$entries = New-Object System.Collections.Generic.List[object]
$wsh = New-Object -ComObject WScript.Shell
function Add-ShortcutFile($file, $source) {
  $name = [System.IO.Path]::GetFileNameWithoutExtension($file.Name)
  if ($file.Extension -ieq '.lnk') {
    $l = $wsh.CreateShortcut($file.FullName)
    $entries.Add([ordered]@{ name = $name; launchTarget = $file.FullName; kind = 'shortcut'; source = $source; location = $file.FullName; shortcutTarget = [string]$l.TargetPath; arguments = [string]$l.Arguments; workingDirectory = [string]$l.WorkingDirectory })
  } elseif ($file.Extension -ieq '.url') {
    $url = ''
    foreach ($line in (Get-Content -LiteralPath $file.FullName)) { if ($line -match '^URL=(.*)$') { $url = $Matches[1].Trim() } }
    $entries.Add([ordered]@{ name = $name; launchTarget = $file.FullName; kind = 'url_shortcut'; source = $source; location = $file.FullName; shortcutTarget = $url })
  }
}
$shortcutDirs = @(
  @{ p = (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'); s = 'start_menu' },
  @{ p = (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'); s = 'start_menu' },
  @{ p = (Join-Path $env:PUBLIC 'Desktop'); s = 'desktop' },
  @{ p = [Environment]::GetFolderPath('Desktop'); s = 'desktop' }
)
$seenDirs = @{}
foreach ($d in $shortcutDirs) {
  if (-not $d.p -or -not (Test-Path -LiteralPath $d.p)) { continue }
  $key = $d.p.ToLower()
  if ($seenDirs.ContainsKey($key)) { continue }
  $seenDirs[$key] = 1
  Get-ChildItem -LiteralPath $d.p -Recurse -File -Force | Where-Object { $_.Extension -ieq '.lnk' -or $_.Extension -ieq '.url' } | ForEach-Object { Add-ShortcutFile $_ $d.s }
}
$shell = New-Object -ComObject Shell.Application
$appsFolder = $shell.NameSpace('shell:AppsFolder')
if ($appsFolder) {
  foreach ($it in $appsFolder.Items()) {
    $p = [string]$it.Path
    if (-not $p) { continue }
    if ($p -match '^[a-zA-Z]:\\\\' -or $p -match '^\\\\\\\\') {
      $entries.Add([ordered]@{ name = [string]$it.Name; launchTarget = $p; kind = 'application'; source = 'apps_folder'; shortcutTarget = $p })
    } elseif ($p -match '^[a-zA-Z][a-zA-Z0-9+.-]*://') {
      $entries.Add([ordered]@{ name = [string]$it.Name; launchTarget = $p; kind = 'url_shortcut'; source = 'apps_folder'; shortcutTarget = $p })
    } else {
      $target = [string]$it.ExtendedProperty('System.Link.TargetParsingPath')
      $e = [ordered]@{ name = [string]$it.Name; launchTarget = ('shell:AppsFolder\\' + $p); kind = 'packaged_app'; source = 'apps_folder'; appUserModelId = $p }
      if ($target) { $e.shortcutTarget = $target }
      $entries.Add($e)
    }
  }
}
$uninstallRoots = @(
  'Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'Registry::HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
)
foreach ($root in $uninstallRoots) {
  foreach ($k in (Get-ChildItem -LiteralPath $root)) {
    $props = Get-ItemProperty -LiteralPath $k.PSPath
    $dn = [string]$props.DisplayName
    if (-not $dn) { continue }
    if ($props.SystemComponent -eq 1) { continue }
    if ($props.ParentKeyName) { continue }
    $icon = [string]$props.DisplayIcon
    $exe = ''
    if ($icon) {
      $icon = $icon.Trim()
      if ($icon.StartsWith('"')) { $end = $icon.IndexOf('"', 1); if ($end -gt 1) { $icon = $icon.Substring(1, $end - 1) } }
      else { $icon = ($icon -replace ',\\s*-?\\d+\\s*$', '') }
      if ($icon -match '\\.exe$') { $exe = $icon }
    }
    $loc = [string]$props.InstallLocation
    if (-not $exe) { continue }
    $target = $exe
    $e = [ordered]@{ name = $dn; launchTarget = $target; kind = 'installed_program'; source = 'uninstall_registry' }
    if ($exe) { $e.shortcutTarget = $exe }
    if ($loc) { $e.installLocation = $loc }
    $entries.Add($e)
  }
}
foreach ($k in (Get-ChildItem -LiteralPath 'Registry::HKEY_CLASSES_ROOT')) {
  $names = $k.GetValueNames()
  if (-not ($names -contains 'URL Protocol')) { continue }
  $scheme = $k.PSChildName
  $cmd = ''
  try { $cmd = [string](Get-Item -LiteralPath ('Registry::HKEY_CLASSES_ROOT\\' + $scheme + '\\shell\\open\\command')).GetValue('') } catch {}
  $handler = ''
  if ($cmd) {
    $c = $cmd.Trim()
    if ($c.StartsWith('"')) { $end = $c.IndexOf('"', 1); if ($end -gt 1) { $handler = $c.Substring(1, $end - 1) } }
    else { $m = [regex]::Match($c, '^.*?\\.exe', 'IgnoreCase'); if ($m.Success) { $handler = $m.Value } else { $handler = ($c -split '\\s+')[0] } }
  }
  $e = [ordered]@{ name = $scheme; launchTarget = ($scheme + ':'); kind = 'protocol'; source = 'url_protocol'; protocol = $scheme }
  if ($handler) { $e.handler = $handler }
  $entries.Add($e)
}
ConvertTo-Json -InputObject @($entries | ForEach-Object { [pscustomobject]$_ }) -Depth 3 -Compress
`;

function parseCatalogJson(stdout: string): AppCatalogEntry[] {
  const text = stdout.replace(/^\uFEFF/, "").trim();
  if (!text) return [];
  const parsed = JSON.parse(text) as unknown;
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  const out: AppCatalogEntry[] = [];
  for (const item of arr) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== "string" || typeof rec.launchTarget !== "string") continue;
    const entry: AppCatalogEntry = {
      name: rec.name,
      launchTarget: rec.launchTarget,
      kind: rec.kind as AppEntryKind,
      source: rec.source as AppEntrySource,
    };
    for (const k of [
      "location",
      "shortcutTarget",
      "arguments",
      "workingDirectory",
      "appUserModelId",
      "protocol",
      "handler",
      "installLocation",
    ] as const) {
      const v = rec[k];
      if (typeof v === "string" && v.length > 0) entry[k] = v;
    }
    out.push(entry);
  }
  return out;
}

export async function collectWindowsCatalog(
  runner: CommandRunner = defaultRunner,
): Promise<AppCatalogEntry[]> {
  const encoded = Buffer.from(WINDOWS_CATALOG_SCRIPT, "utf16le").toString("base64");
  const { stdout } = await runner("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    encoded,
  ]);
  return parseCatalogJson(stdout);
}

async function readPlistJson(
  file: string,
  runner: CommandRunner,
): Promise<Record<string, unknown> | undefined> {
  try {
    const { stdout } = await runner("/usr/bin/plutil", ["-convert", "json", "-o", "-", file]);
    const parsed = JSON.parse(stdout) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function readBundleNames(bundlePath: string, runner: CommandRunner): Promise<string[]> {
  const names = new Set<string>();
  names.add(path.basename(bundlePath).replace(/\.app$/i, ""));
  try {
    const { stdout } = await runner("/usr/bin/plutil", [
      "-convert",
      "json",
      "-o",
      "-",
      path.join(bundlePath, "Contents", "Info.plist"),
    ]);
    const info = JSON.parse(stdout) as Record<string, unknown>;
    for (const k of ["CFBundleDisplayName", "CFBundleName"]) {
      const v = info[k];
      if (typeof v === "string" && v.trim()) names.add(v.trim());
    }
  } catch {
    // Info.plist unreadable: fall back to the bundle file name.
  }
  // Localized display names (for example Korean) live in InfoPlist.loctable or per-language strings.
  const resources = path.join(bundlePath, "Contents", "Resources");
  const collect = (obj: unknown): void => {
    if (typeof obj !== "object" || obj === null) return;
    const rec = obj as Record<string, unknown>;
    for (const k of ["CFBundleDisplayName", "CFBundleName"]) {
      const v = rec[k];
      if (typeof v === "string" && v.trim()) names.add(v.trim());
    }
  };
  const loctable = await readPlistJson(path.join(resources, "InfoPlist.loctable"), runner);
  if (loctable) {
    for (const v of Object.values(loctable)) collect(v);
  } else {
    try {
      for (const dir of await readdir(resources)) {
        if (!dir.endsWith(".lproj")) continue;
        const parsed = await readPlistJson(path.join(resources, dir, "InfoPlist.strings"), runner);
        if (parsed) collect(parsed);
      }
    } catch {
      // No Resources directory.
    }
  }
  return [...names];
}

async function listBundles(dir: string, depth: number): Promise<string[]> {
  const out: string[] = [];
  let items: Dirent[];
  try {
    items = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const item of items) {
    const full = path.join(dir, item.name);
    if (item.name.toLowerCase().endsWith(".app")) {
      out.push(full);
    } else if (depth > 0 && item.isDirectory() && !item.name.startsWith(".")) {
      out.push(...(await listBundles(full, depth - 1)));
    }
  }
  return out;
}

export async function collectMacCatalog(
  runner: CommandRunner = defaultRunner,
  homeDir: string = os.homedir(),
): Promise<AppCatalogEntry[]> {
  const roots: { dir: string; depth: number }[] = [
    { dir: "/Applications", depth: 2 },
    { dir: path.join(homeDir, "Applications"), depth: 2 },
    { dir: "/System/Applications", depth: 2 },
  ];
  const bundles = new Set<string>();
  for (const r of roots) {
    for (const b of await listBundles(r.dir, r.depth)) bundles.add(b);
  }
  try {
    const { stdout } = await runner("/usr/bin/mdfind", [
      "kMDItemContentType == 'com.apple.application-bundle'",
    ]);
    for (const line of stdout.split("\n")) {
      const p = line.trim();
      if (p.toLowerCase().endsWith(".app")) bundles.add(p);
    }
  } catch {
    // Spotlight unavailable: folder scan results are still returned.
  }
  const entries: AppCatalogEntry[] = [];
  const bundleList = [...bundles];
  const namesByBundle = new Map<string, string[]>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < bundleList.length) {
      const bundle = bundleList[next];
      next += 1;
      if (bundle === undefined) continue;
      namesByBundle.set(bundle, await readBundleNames(bundle, runner));
    }
  };
  await Promise.all(Array.from({ length: Math.min(16, bundleList.length) }, () => worker()));
  for (const bundle of bundleList) {
    const inFolder = roots.some((r) => bundle.startsWith(r.dir + path.sep));
    const names = namesByBundle.get(bundle) ?? [path.basename(bundle).replace(/\.app$/i, "")];
    const [primary, ...aliases] = names;
    entries.push({
      name: primary ?? path.basename(bundle),
      launchTarget: bundle,
      kind: "application",
      source: inFolder ? "applications_folder" : "spotlight",
      location: bundle,
      ...(aliases.length > 0 ? { aliases } : {}),
    });
  }
  return entries;
}

export interface ParsedDesktopEntry {
  type?: string;
  name?: string;
  localizedNames: string[];
  genericNames: string[];
  keywords: string[];
  exec?: string;
  tryExec?: string;
  workingDirectory?: string;
  startupWmClass?: string;
  hidden: boolean;
  noDisplay: boolean;
  mimeTypes: string[];
}

export function parseDesktopEntry(content: string): ParsedDesktopEntry {
  const result: ParsedDesktopEntry = {
    localizedNames: [],
    genericNames: [],
    keywords: [],
    hidden: false,
    noDisplay: false,
    mimeTypes: [],
  };
  let inDesktopEntry = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inDesktopEntry = line === "[Desktop Entry]";
      continue;
    }
    if (!inDesktopEntry) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!value) continue;

    if (key === "Type") result.type = value;
    else if (key === "Name") result.name = value;
    else if (/^Name\[[^\]]+\]$/.test(key)) result.localizedNames.push(value);
    else if (key === "GenericName" || /^GenericName\[[^\]]+\]$/.test(key)) {
      result.genericNames.push(value);
    } else if (key === "Keywords" || /^Keywords\[[^\]]+\]$/.test(key)) {
      for (const kw of value.split(";")) {
        const trimmed = kw.trim();
        if (trimmed) result.keywords.push(trimmed);
      }
    } else if (key === "Exec") result.exec = value;
    else if (key === "TryExec") result.tryExec = value;
    else if (key === "Path") result.workingDirectory = value;
    else if (key === "StartupWMClass") result.startupWmClass = value;
    else if (key === "Hidden") result.hidden = value.toLowerCase() === "true";
    else if (key === "NoDisplay") result.noDisplay = value.toLowerCase() === "true";
    else if (key === "MimeType") {
      for (const mt of value.split(";")) {
        const trimmed = mt.trim();
        if (trimmed) result.mimeTypes.push(trimmed);
      }
    }
  }
  return result;
}

export function splitDesktopExec(execLine: string): { target?: string; args?: string } {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < execLine.length; i++) {
    const ch = execLine[i] ?? "";
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < execLine.length) {
        current += execLine[i + 1] ?? "";
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else if (ch === "\\" && i + 1 < execLine.length) {
      current += execLine[i + 1] ?? "";
      i += 1;
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);

  const cleaned: string[] = [];
  for (const tok of tokens) {
    if (/^%[fFuUdDnNickvm]$/.test(tok)) continue;
    cleaned.push(tok.replace(/%%/g, "%"));
  }
  const [target, ...rest] = cleaned;
  return {
    ...(target ? { target } : {}),
    ...(rest.length > 0 ? { args: rest.join(" ") } : {}),
  };
}

async function isExecutableAvailable(cmd: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (path.isAbsolute(cmd)) {
    try {
      await access(cmd);
      return true;
    } catch {
      return false;
    }
  }
  const pathEnv = env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    try {
      await access(path.join(dir, cmd));
      return true;
    } catch {
      // keep searching
    }
  }
  return false;
}

export function resolveLinuxApplicationDirs(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string[] {
  const rawDataHome = env.XDG_DATA_HOME?.trim();
  const dataHome =
    rawDataHome && path.posix.isAbsolute(rawDataHome)
      ? rawDataHome
      : path.posix.join(homeDir, ".local", "share");

  const rawDataDirs = env.XDG_DATA_DIRS?.trim();
  const dataDirs = (
    rawDataDirs ? rawDataDirs.split(":") : ["/usr/local/share", "/usr/share"]
  ).filter((d) => d.length > 0 && path.posix.isAbsolute(d));
  if (dataDirs.length === 0) {
    dataDirs.push("/usr/local/share", "/usr/share");
  }

  const candidates = [
    path.posix.join(dataHome, "applications"),
    path.posix.join(homeDir, ".local", "share", "flatpak", "exports", "share", "applications"),
    ...dataDirs.map((d) => path.posix.join(d, "applications")),
    "/var/lib/flatpak/exports/share/applications",
    "/var/lib/snapd/desktop/applications",
  ];
  return [...new Set(candidates)];
}

async function listDesktopFiles(
  rootDir: string,
  relPrefix = "",
  depth = 2,
): Promise<{ id: string; fullPath: string }[]> {
  const dir = relPrefix ? path.join(rootDir, relPrefix) : rootDir;
  let items: Dirent[];
  try {
    items = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { id: string; fullPath: string }[] = [];
  for (const item of items) {
    const rel = relPrefix ? path.join(relPrefix, item.name) : item.name;
    const full = path.join(rootDir, rel);
    if (item.name.endsWith(".desktop") && (item.isFile() || item.isSymbolicLink())) {
      out.push({ id: rel.replaceAll(path.sep, "-"), fullPath: full });
    } else if (depth > 0 && item.isDirectory() && !item.name.startsWith(".")) {
      out.push(...(await listDesktopFiles(rootDir, rel, depth - 1)));
    }
  }
  return out;
}

export async function collectLinuxCatalog(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): Promise<AppCatalogEntry[]> {
  const dirs = resolveLinuxApplicationDirs(env, homeDir);
  const seenIds = new Set<string>();
  const entries: AppCatalogEntry[] = [];
  const seenProtocols = new Set<string>();

  for (const dir of dirs) {
    const files = await listDesktopFiles(dir);
    for (const file of files) {
      if (seenIds.has(file.id)) continue;
      seenIds.add(file.id);

      let content: string;
      try {
        content = await readFile(file.fullPath, "utf8");
      } catch {
        continue;
      }
      const parsed = parseDesktopEntry(content);
      if (parsed.type !== "Application" || parsed.hidden || parsed.noDisplay || !parsed.name) {
        continue;
      }
      if (parsed.tryExec && !(await isExecutableAvailable(parsed.tryExec, env))) {
        continue;
      }
      const execParts = parsed.exec ? splitDesktopExec(parsed.exec) : {};
      const aliasSet = new Set<string>();
      for (const a of [
        ...parsed.localizedNames,
        ...parsed.genericNames,
        ...parsed.keywords,
        ...(parsed.startupWmClass ? [parsed.startupWmClass] : []),
      ]) {
        if (a && a !== parsed.name) aliasSet.add(a);
      }
      const aliases = [...aliasSet];

      entries.push({
        name: parsed.name,
        launchTarget: file.fullPath,
        kind: "shortcut",
        source: "xdg_applications",
        location: file.fullPath,
        ...(execParts.target ? { shortcutTarget: execParts.target } : {}),
        ...(execParts.args ? { arguments: execParts.args } : {}),
        ...(parsed.workingDirectory ? { workingDirectory: parsed.workingDirectory } : {}),
        ...(aliases.length > 0 ? { aliases } : {}),
      });

      for (const mt of parsed.mimeTypes) {
        const m = /^x-scheme-handler\/([a-z0-9+.-]+)$/i.exec(mt);
        if (!m?.[1]) continue;
        const scheme = m[1].toLowerCase();
        const protoKey = `${scheme}|${file.fullPath}`;
        if (seenProtocols.has(protoKey)) continue;
        seenProtocols.add(protoKey);
        entries.push({
          name: `${scheme}:// (${parsed.name})`,
          launchTarget: `${scheme}://`,
          kind: "protocol",
          source: "url_protocol",
          protocol: scheme,
          handler: parsed.name,
          ...(execParts.target ? { shortcutTarget: execParts.target } : {}),
          aliases: [scheme, parsed.name, ...aliases],
        });
      }
    }
  }
  return entries;
}

async function snapshotLinuxProcProcesses(): Promise<ProcessSnapshotEntry[] | null> {
  let pids: string[];
  try {
    pids = await readdir("/proc");
  } catch {
    return null;
  }
  const out: ProcessSnapshotEntry[] = [];
  await Promise.all(
    pids.map(async (entry) => {
      if (!/^\d+$/.test(entry)) return;
      const pid = Number(entry);
      let name = "";
      try {
        const cmdline = await readFile(`/proc/${entry}/cmdline`, "utf8");
        const argv0 = cmdline.split("\0")[0]?.trim();
        if (argv0) {
          name = path.basename(argv0);
        }
      } catch {
        // fallback to comm
      }
      if (!name) {
        try {
          name = (await readFile(`/proc/${entry}/comm`, "utf8")).trim();
        } catch {
          return;
        }
      }
      if (name) out.push({ pid, name });
    }),
  );
  return out;
}

export async function snapshotProcesses(
  platform: NodeJS.Platform = process.platform,
  runner: CommandRunner = defaultRunner,
): Promise<ProcessSnapshotEntry[]> {
  if (platform === "win32") {
    const { stdout } = await runner("tasklist.exe", ["/fo", "csv", "/nh"]);
    const out: ProcessSnapshotEntry[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^"([^"]*)","(\d+)"/.exec(line.trim());
      if (m?.[1] && m[2]) out.push({ pid: Number(m[2]), name: m[1] });
    }
    return out;
  }
  if (platform === "linux" && runner === defaultRunner) {
    const procList = await snapshotLinuxProcProcesses();
    if (procList !== null) return procList;
  }
  const { stdout } = await runner("/bin/ps", ["-axo", "pid=,comm="]);
  const out: ProcessSnapshotEntry[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m?.[1] && m[2]) out.push({ pid: Number(m[1]), name: path.basename(m[2].trim()) });
  }
  return out;
}

/** Reads a .url internet shortcut's URL, if the target is such a file. */
export async function readInternetShortcutUrl(target: string): Promise<string | undefined> {
  if (!/\.url$/i.test(target)) return undefined;
  try {
    const text = await readFile(target, "latin1");
    const m = /^URL=(.*)$/im.exec(text);
    return m?.[1]?.trim();
  } catch {
    return undefined;
  }
}

/** True when the target is a URL with a scheme (not a Windows drive path) handed to a registered handler. */
export function isHandlerUrl(target: string): boolean {
  if (/^[a-zA-Z]:[\\/]/.test(target)) return false;
  // shell: targets (for example shell:AppsFolder packaged apps) launch apps directly.
  if (/^shell:/i.test(target)) return false;
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target);
}
