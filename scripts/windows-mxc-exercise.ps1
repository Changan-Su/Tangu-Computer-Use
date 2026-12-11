param(
    [Parameter(Mandatory)] [string]$Report,
    [Parameter(Mandatory)] [string]$Executor
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class MxcSessions {
    [StructLayout(LayoutKind.Sequential)] struct Info {
        public int id;
        public IntPtr stationName;
        public int state;
    }
    [DllImport("wtsapi32.dll", SetLastError = true)]
    static extern bool WTSEnumerateSessions(IntPtr server, int reserved, int version, out IntPtr list, out int count);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);
    public static int[] Ids() {
        if (!WTSEnumerateSessions(IntPtr.Zero, 0, 1, out var list, out var count))
            throw new System.ComponentModel.Win32Exception();
        try {
            var result = new List<int>();
            for (int i = 0; i < count; i++)
                result.Add(Marshal.PtrToStructure<Info>(list + i * Marshal.SizeOf<Info>()).id);
            return result.ToArray();
        } finally { WTSFreeMemory(list); }
    }
}
'@
function Read-Identity {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($sid)))
}
$hostSession = [Diagnostics.Process]::GetCurrentProcess().SessionId
$hostIdentity = Read-Identity
$before = @([MxcSessions]::Ids())
$marker = [guid]::NewGuid().ToString('N').Substring(0,12)

function Run-Workload([string]$Tag,[string]$Payload) {
    $base = Join-Path $Report $Tag
    $payloadBytes = [Text.Encoding]::Unicode.GetBytes($Payload)
    $encoded = [Convert]::ToBase64String($payloadBytes)
    $pwsh = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    [ordered]@{
        version = '1.0.0'; containerId = "forsion-p6-$Tag-$marker"; containment = 'isolation_session'
        network = @{ egress = @{ default = 'allow' }; ingress = @{ default = 'allow'; hostLoopback = 'allow' } }
        process = @{
            commandLine = "$pwsh -NoProfile -NonInteractive -STA -EncodedCommand $encoded"
            cwd = $env:SystemRoot; env = @("FORSION_P6_MARKER=$marker")
            inheritDefaultEnv = $true; timeout = 40000
        }
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath "$base.config.json" -Encoding utf8NoBOM
    $start = @{
        FilePath = $Executor; ArgumentList = ('"' + "$base.config.json" + '"')
        RedirectStandardOutput = "$base.stdout.txt"; RedirectStandardError = "$base.stderr.txt"
        PassThru = $true; WindowStyle = 'Hidden'
    }
    $request = Start-Process @start
    if (!$request.WaitForExit(80000)) { $request.Kill(); throw "MXC $Tag did not complete." }
    $after = @([MxcSessions]::Ids())
    $outputLine = Get-Content -LiteralPath "$base.stdout.txt" | Where-Object { $_ -like 'FORSION-P6 *' } | Select-Object -Last 1
    $receipt = if ($outputLine) { $outputLine.Substring(11) | ConvertFrom-Json }
    $receiptProcess = if ($receipt) { Get-Process -Id $receipt.pid -ErrorAction SilentlyContinue }
    $sameSessionList = !(Compare-Object ($before | Sort-Object) ($after | Sort-Object))
    $result = [ordered]@{
        status = $request.ExitCode; hostSession = $hostSession; hostIdentity = $hostIdentity
        sessionsBefore = $before; sessionsAfter = $after; sessionListRestored = $sameSessionList
        workloadPidExited = if ($receipt) { !$receiptProcess } else { $null }
        distinctSession = if ($receipt) { $receipt.session -ne $hostSession } else { $null }
        distinctIdentity = if ($receipt) { $receipt.sidHash -ne $hostIdentity } else { $null }
        receipt = $receipt
    }
    $result | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath "$base.summary.json"
    $result | ConvertTo-Json -Depth 12 | Write-Host
    if ($request.ExitCode -ne 0 -or !$receipt -or $receipt.marker -ne $marker) { throw "MXC $Tag did not return the workload receipt." }
    if (!$sameSessionList -or $receiptProcess -or $receipt.session -eq $hostSession -or $receipt.sidHash -eq $hostIdentity) {
        throw "MXC $Tag identity, session, or cleanup verification failed."
    }
}
$identitySource = @'
$sha = [Security.Cryptography.SHA256]::Create()
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$sidHash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($id.User.Value))).Replace('-','')
$sha.Dispose()
$local = [Diagnostics.Process]::GetCurrentProcess()
$receipt = [ordered]@{
    marker = $env:FORSION_P6_MARKER; pid = $PID; session = $local.SessionId; sidHash = $sidHash
    userInteractive = [Environment]::UserInteractive
}
'@
$emit = 'Write-Output ("FORSION-P6 " + ($receipt | ConvertTo-Json -Compress -Depth 12))'
Run-Workload 'lifecycle' ($identitySource + [Environment]::NewLine + $emit)

