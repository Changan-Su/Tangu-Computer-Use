param([Parameter(Mandatory)] [string]$Report)
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_JOB -ne 'mxc-discovery') {
    throw 'This measurement runs only on the disposable GitHub-hosted Windows job.'
}
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Report | Out-Null

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ProbeDesktop {
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int bytes, out int needed);
    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode)] static extern bool WTSQuerySessionInformation(IntPtr server, int id, int info, out IntPtr buffer, out uint bytes);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);
    public static string InputDesktop() {
        var desktop = OpenInputDesktop(0, false, 1);
        if (desktop == IntPtr.Zero) return "";
        try {
            var name = new StringBuilder(256);
            return GetUserObjectInformation(desktop, 2, name, 512, out _) ? name.ToString() : "";
        } finally { CloseDesktop(desktop); }
    }
    public static int SessionState(int id) {
        if (!WTSQuerySessionInformation(IntPtr.Zero, id, 8, out var buffer, out var bytes)) return -1;
        try { return bytes >= sizeof(int) ? Marshal.ReadInt32(buffer) : -1; }
        finally { WTSFreeMemory(buffer); }
    }
}
'@
$os = Get-CimInstance Win32_OperatingSystem
$release = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$explorer = @(Get-Process explorer -ErrorAction SilentlyContinue | Where-Object SessionId -eq $session | Select-Object -ExpandProperty Id)
$desktop = [ProbeDesktop]::InputDesktop()
$state = [ProbeDesktop]::SessionState($session)
$arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
$environment = [ordered]@{
    caption = $os.Caption; edition = $release.EditionID; windowsRelease = $release.DisplayVersion
    build = "$($release.CurrentBuild).$($release.UBR)"; architecture = $arch
    sessionId = $session; wtsConnectState = $state; userInteractive = [Environment]::UserInteractive
    inputDesktop = $desktop; explorerPidsInSession = $explorer
}
$environment | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Report 'environment.json')
if ($session -eq 0 -or $state -ne 0 -or $desktop -ne 'Default' -or $explorer.Count -eq 0 -or ![Environment]::UserInteractive) {
    'Skipped because the runner could not prove an active logged-in Explorer session.' | Set-Content -LiteralPath (Join-Path $Report 'skipped.txt')
    return
}
if ($os.Caption -notmatch 'Windows 11' -or $arch -ne 'Arm64') { throw 'Expected native Windows 11 ARM64.' }

$source = 'https://github.com/microsoft/mxc/releases/download/v1.2.0/mxc-release-binaries.zip'
$expected = '0b90248f8bcf84e955ca411dd63b23892a114d5b8819d8c1506caebafa78c79f'
$download = Join-Path $env:RUNNER_TEMP 'mxc-release-binaries.zip'
$binaryPath = Join-Path $env:RUNNER_TEMP 'forsion-mxc-arm64'
New-Item -ItemType Directory -Force -Path $binaryPath | Out-Null
Invoke-WebRequest -Uri $source -OutFile $download -TimeoutSec 120
$actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $download).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "Microsoft release ZIP digest mismatch. Saw $actual." }

$zip = [IO.Compression.ZipFile]::OpenRead($download)
try {
    $matches = @($zip.Entries | Where-Object FullName -Match '(?:^|/)arm64/wxc-exec\.exe$')
    if ($matches.Count -ne 1) { throw 'The archive did not contain one ARM64 executor.' }
    $entry = $matches[0]
    $root = $entry.FullName.Substring(0, $entry.FullName.Length - $entry.Name.Length)
    $files = @($zip.Entries | Where-Object {
        $_.FullName.StartsWith($root,[StringComparison]::Ordinal) -and
        $_.FullName -eq ($root + $_.Name) -and ($_.Name -eq 'wxc-exec.exe' -or $_.Name -match '^[a-zA-Z0-9_.-]+\.dll$')
    })
    foreach ($file in $files) {
        [IO.Compression.ZipFileExtensions]::ExtractToFile($file, (Join-Path $binaryPath $file.Name))
    }
} finally { $zip.Dispose() }

$exe = Join-Path $binaryPath 'wxc-exec.exe'
$signature = Get-AuthenticodeSignature -LiteralPath $exe
[ordered]@{
    source = $source; zipSha256 = $actual
    executorSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash
    signatureStatus = $signature.Status.ToString(); publisher = $signature.SignerCertificate.Subject
} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Report 'identity.json')
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'CN=Microsoft Corporation(?:,|$)') {
    throw 'The Microsoft Authenticode signature is invalid.'
}

$stdout = Join-Path $Report 'probe.stdout.json'
$stderr = Join-Path $Report 'probe.stderr.txt'
$child = Start-Process -FilePath $exe -ArgumentList '--probe' -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru -WindowStyle Hidden
if (!$child.WaitForExit(30000)) {
    $child.Kill()
    throw 'The signed discovery executable timed out.'
}
$child.ExitCode | Set-Content -LiteralPath (Join-Path $Report 'exit-code.txt')
Get-Content -LiteralPath $stdout -Raw
if ($child.ExitCode -ne 0) { exit $child.ExitCode }
$discovery = Get-Content -LiteralPath $stdout -Raw | ConvertFrom-Json
if ($discovery.probes.isolationSessionAvailable -eq $true) {
    & (Join-Path $PSScriptRoot 'windows-mxc-exercise.ps1') -Report $Report -Executor $exe
}

