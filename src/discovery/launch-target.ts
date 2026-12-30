import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  type CommandRunner,
  defaultRunner,
  parseDesktopEntry,
  splitDesktopExec,
} from "./app-discovery.js";

const WINDOWS_RESOLVE_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false",
  "$names = New-Object System.Collections.Generic.List[string]",
  "$hosts = @('explorer.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe', 'rundll32.exe', 'conhost.exe', 'mmc.exe', 'control.exe')",
  "function Add-ResolvedTarget([string]$p, [string]$arguments) {",
  "  if (-not $p) { return }",
  "  $leaf = ($p -split '[\\\\/]')[-1]",
  "  if (($hosts -contains $leaf.ToLowerInvariant()) -and $arguments.Trim()) {",
  "    # An OS host with arguments launches something else; do not identify it as that host.",
  "    $single = $arguments.Trim().Trim([char]34)",
  "    if ($leaf -ieq 'explorer.exe' -and $single -match '^[a-zA-Z]:.*\\.exe$') {",
  "      $names.Add($single)",
  "    }",
  "    return",
  "  }",
  "  $names.Add($p)",
  "}",
  "if ($target -match '\\.lnk$') {",
  "  $w = New-Object -ComObject WScript.Shell",
  "  $l = $w.CreateShortcut($target)",
  "  $shortcutArgs = [string]$l.Arguments",
  "  $delegate = $shortcutArgs.Trim().Trim([char]34)",
  "  if (([string]$l.TargetPath -split '[\\\\/]')[-1] -ieq 'explorer.exe' -and $delegate -match '^shell:AppsFolder') {",
  "    $target = $delegate",
  "  } elseif ($l.TargetPath) {",
  "    Add-ResolvedTarget ([string]$l.TargetPath) $shortcutArgs",
  "  }",
  "}",
  "if ($target -match '^shell:AppsFolder[\\\\/](.+)$') {",
  "  $id = $Matches[1]",
  "  $s = New-Object -ComObject Shell.Application",
  "  $it = $s.NameSpace('shell:AppsFolder').ParseName($id)",
  "  if ($it) {",
  "    if ($it.Name) { $names.Add([string]$it.Name) }",
  "    $p = [string]$it.ExtendedProperty('System.Link.TargetParsingPath')",
  "    if ($p) { Add-ResolvedTarget $p ([string]$it.ExtendedProperty('System.Link.Arguments')) }",
  "  }",
  "  if ($id -match '^([^!]+?)_([^_!]+)!([^!]+)$') {",
  "    $pkg = $Matches[1]; $pub = $Matches[2]; $app = $Matches[3]",
  "    foreach ($package in @(Get-AppxPackage -Name $pkg)) {",
  "      if ($package.PackageFamilyName -ine ($pkg + '_' + $pub)) { continue }",
  "      $manifest = Join-Path $package.InstallLocation 'AppxManifest.xml'",
  "      if (Test-Path -LiteralPath $manifest) {",
  "        [xml]$xml = Get-Content -LiteralPath $manifest -Raw",
  "        foreach ($a in $xml.Package.Applications.Application) {",
  "          if ([string]$a.Id -ieq $app -and $a.Executable) { $names.Add([string]$a.Executable) }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
  "ConvertTo-Json -InputObject @($names.ToArray()) -Compress",
].join("\n");

function fileName(value: string): string {
  return (value.split(/[\\/]/).pop() ?? value).replace(/\.exe$/i, "");
}

function addStrings(target: Set<string>, obj: unknown, keys: string[]): void {
  if (typeof obj !== "object" || obj === null) return;
  const rec = obj as Record<string, unknown>;
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v.trim()) target.add(v.trim());
  }
}

async function plist(file: string, runner: CommandRunner): Promise<unknown> {
  try {
    const { stdout } = await runner("/usr/bin/plutil", ["-convert", "json", "-o", "-", file]);
    return JSON.parse(stdout) as unknown;
  } catch {
    return undefined;
  }
}

/** Resolve the actual app behind a shortcut, Windows AppsFolder entry, or macOS bundle. */
export async function resolveLaunchNames(
  target: string,
  platform: NodeJS.Platform,
  runner: CommandRunner = defaultRunner,
): Promise<string[]> {
  try {
    if (platform === "win32") {
      const isShortcut = /\.lnk$/i.test(target);
      if (!isShortcut && !/^shell:AppsFolder[\\/]/i.test(target)) return [];
      if (isShortcut) {
        await access(target);
      }
      const encodedTarget = Buffer.from(target, "utf8").toString("base64");
      const script =
        "$target = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
        encodedTarget +
        "'))\n" +
        WINDOWS_RESOLVE_SCRIPT;
      const { stdout } = await runner("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ]);
      const text = stdout.replace(/^\uFEFF/, "").trim();
      if (!text) return [];
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) return [];
      return [
        ...new Set(
          parsed
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .map(fileName)
            .filter(Boolean),
        ),
      ];
    }
    if (platform === "linux" && /\.desktop$/i.test(target)) {
      const content = await readFile(target, "utf8");
      const parsed = parseDesktopEntry(content);
      const names = new Set<string>();
      if (parsed.name) names.add(parsed.name);
      for (const loc of parsed.localizedNames) names.add(loc);
      if (parsed.startupWmClass) names.add(parsed.startupWmClass);
      if (parsed.exec) {
        const execParts = splitDesktopExec(parsed.exec);
        if (execParts.target) names.add(path.basename(execParts.target));
      }
      return [...names];
    }
    if (platform === "darwin" && /\.app\/?$/i.test(target)) {
      const bundle = target.replace(/\/+$/, "");
      const names = new Set<string>();
      const info = await plist(path.join(bundle, "Contents", "Info.plist"), runner);
      addStrings(names, info, ["CFBundleExecutable", "CFBundleDisplayName", "CFBundleName"]);
      const table = await plist(
        path.join(bundle, "Contents", "Resources", "InfoPlist.loctable"),
        runner,
      );
      if (typeof table === "object" && table !== null) {
        for (const value of Object.values(table)) {
          addStrings(names, value, ["CFBundleDisplayName", "CFBundleName"]);
        }
      } else {
        const resources = path.join(bundle, "Contents", "Resources");
        const dirs = await readdir(resources).catch(() => [] as string[]);
        await Promise.all(
          dirs
            .filter((d) => d.endsWith(".lproj"))
            .map(async (d) => {
              const strings = await plist(path.join(resources, d, "InfoPlist.strings"), runner);
              addStrings(names, strings, ["CFBundleDisplayName", "CFBundleName"]);
            }),
        );
      }
      return [...names];
    }
  } catch {
    // Resolution is only used to identify an existing window; failure leaves the launch unobserved.
  }
  return [];
}
