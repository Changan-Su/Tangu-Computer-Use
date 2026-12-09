import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const appQueryTimeoutMs = 20_000;
const appCatalogScript = String.raw`
$ErrorActionPreference = 'Stop'
$folder = (New-Object -ComObject Shell.Application).NameSpace('shell:AppsFolder')
if (-not $folder) { throw 'Windows AppsFolder is unavailable' }
$links = @{}
$wsh = New-Object -ComObject WScript.Shell
foreach ($root in @([Environment]::GetFolderPath('CommonPrograms'), [Environment]::GetFolderPath('Programs'))) {
  if (-not $root) { continue }
  foreach ($file in Get-ChildItem -LiteralPath $root -Filter '*.lnk' -File -Recurse -ErrorAction SilentlyContinue) {
    try {
      $link = $wsh.CreateShortcut($file.FullName)
      if ($link.TargetPath -and $link.TargetPath.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) {
        $links[$file.BaseName] = @($links[$file.BaseName]) + $link.TargetPath
      }
    } catch {}
  }
}
$packages = @{}
foreach ($package in Get-AppxPackage -ErrorAction SilentlyContinue) {
  $packages[$package.PackageFamilyName] = $package.InstallLocation
}
$items = @(foreach ($item in $folder.Items()) {
  $id = [string]$item.Path
  $name = [string]$item.Name
  if (-not $id -or -not $name) { continue }
  $target = ''
  try { $target = [string]$item.ExtendedProperty('System.Link.TargetParsingPath') } catch {}
  if (-not $target -and $links.ContainsKey($name)) {
    $targets = @($links[$name] | Where-Object { $_ } | Sort-Object -Unique)
    if ($targets.Count -eq 1) { $target = $targets[0] }
  }
  $family = $id.Split('!')[0]
  @{ id = $id; name = $name; target = $target; packageRoot = [string]$packages[$family] }
})
$knownTargets = @{}
foreach ($item in $items) {
  if ($item.target) { $knownTargets[$item.target] = $true }
}
foreach ($root in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths')) {
  foreach ($key in Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue) {
    $target = ([string]$key.GetValue('')).Trim('"')
    if ($target -notmatch '^[a-z]:\\.*\.exe$' -or $knownTargets.ContainsKey($target)) { continue }
    $knownTargets[$target] = $true
    $items += @{ id = 'app-path:' + $target; name = $key.PSChildName; target = $target; packageRoot = '' }
  }
}
if ($env:TANGU_CU_APP_ID) {
  $matches = @($items | Where-Object { $_.id -ceq $env:TANGU_CU_APP_ID })
  if ($matches.Count -ne 1) { throw 'Installed app identity changed' }
  $registered = $matches[0]
  if ($registered.target -cne [string]$env:TANGU_CU_APP_TARGET -or $registered.packageRoot -cne [string]$env:TANGU_CU_APP_PACKAGE) {
    throw 'Installed app target changed'
  }
  if ($registered.packageRoot -and $registered.id.Contains('!')) {
    $registeredItem = $folder.ParseName($registered.id)
    if (-not $registeredItem) { throw 'Packaged app registration is no longer available' }
    $registeredItem.InvokeVerb('open')
  } elseif ($registered.target -match '^[a-z]:\\' -and
      $registered.target.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase) -and
      (Test-Path -LiteralPath $registered.target -PathType Leaf)) {
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $registered.target
    $start.WorkingDirectory = [IO.Path]::GetDirectoryName($registered.target)
    $start.UseShellExecute = $false
    $process = [Diagnostics.Process]::Start($start)
    if ($process) { $process.Dispose() }
  } else { throw 'Installed app has no launchable executable or packaged identity' }
  exit
}
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
ConvertTo-Json -InputObject $items -Compress
`;

const processPathsScript = String.raw`
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$processes = if ($env:TANGU_CU_APP_PIDS -eq '*') { Get-Process } else { Get-Process -Id ($env:TANGU_CU_APP_PIDS.Split(',') -as [int[]]) -ErrorAction SilentlyContinue }
$rows = @(foreach ($p in $processes) {
  try {
    if ($p.Path) { @{ pid = $p.Id; path = $p.Path } }
  } catch {}
})
ConvertTo-Json -InputObject $rows -Compress
`;

export interface WindowsInstalledApp {
  id: string;
  name: string;
  target: string;
  packageRoot: string;
}

async function runWindowsAppQuery(script: string, env: Record<string, string>, signal?: AbortSignal): Promise<string> {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const powershell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = Buffer.from(script, 'utf16le').toString('base64');
  try {
    const { stdout } = await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
      env: { ...process.env, TANGU_CU_APP_ID: '', ...env }, windowsHide: true, timeout: appQueryTimeoutMs, maxBuffer: 4 * 1024 * 1024, signal,
    });
    return stdout;
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as { killed?: boolean }).killed) throw new Error(`Windows did not answer the installed app query within ${appQueryTimeoutMs / 1000} s.`);
    throw error;
  }
}

export const windowsAppCatalog = {
  async installed(signal?: AbortSignal): Promise<WindowsInstalledApp[]> {
    return JSON.parse(await runWindowsAppQuery(appCatalogScript, {}, signal));
  },
  async paths(pids: number[] | undefined, signal?: AbortSignal): Promise<Map<number, string>> {
    if (pids?.length === 0) return new Map();
    const rows: { pid: number; path: string }[] = JSON.parse(await runWindowsAppQuery(processPathsScript, {
      TANGU_CU_APP_PIDS: pids ? [...new Set(pids)].join(',') : '*',
    }, signal));
    return new Map(rows.map(row => [row.pid, row.path]));
  },
  async launch(app: WindowsInstalledApp, signal?: AbortSignal): Promise<void> {
    await runWindowsAppQuery(appCatalogScript, {
      TANGU_CU_APP_ID: app.id, TANGU_CU_APP_TARGET: app.target, TANGU_CU_APP_PACKAGE: app.packageRoot,
    }, signal);
  },
};

const appAliases = new Map([['cloudmusic', ['网易云音乐', 'NetEase Cloud Music']]]);

function normalizedName(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\.exe$/, '').replace(/[\s_-]+/g, '');
}

export function windowsAppName(value: string): string {
  const name = normalizedName(value);
  for (const [key, aliases] of appAliases) {
    if (aliases.some(alias => normalizedName(alias) === name)) return key;
  }
  return name;
}

export function windowsSearchNames(processName: string, displayName?: string): string[] {
  return [processName, ...(displayName ? [displayName] : []), ...(appAliases.get(windowsAppName(processName)) ?? [])];
}

function normalizedPath(value: string): string {
  return win32.normalize(value).toLowerCase();
}

export function windowsInstalledMatches(app: WindowsInstalledApp, query: string, id: string): boolean {
  if (id) return app.id.toLowerCase() === id.toLowerCase();
  if (win32.isAbsolute(query)) return !!app.target && normalizedPath(app.target) === normalizedPath(query);
  return [app.name, win32.basename(app.target)].some(name => !!name && windowsAppName(name) === windowsAppName(query));
}

export function windowsProcessMatches(app: WindowsInstalledApp, processPath: string): boolean {
  if (!win32.isAbsolute(processPath)) return false;
  const candidate = normalizedPath(processPath);
  if (win32.isAbsolute(app.target)) return normalizedPath(app.target) === candidate;
  return !!app.packageRoot && candidate.startsWith(normalizedPath(app.packageRoot).replace(/\\+$/, '') + '\\');
}
