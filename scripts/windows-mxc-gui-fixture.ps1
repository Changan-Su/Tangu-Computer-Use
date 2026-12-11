param([Parameter(Mandatory)] [System.Collections.IDictionary]$Receipt)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing,UIAutomationClient,UIAutomationTypes
$refs = @([System.Windows.Forms.Form].Assembly.Location, [System.Drawing.Bitmap].Assembly.Location,
    [Windows.Automation.AutomationElement].Assembly.Location, [Windows.Automation.InvokePatternIdentifiers].Assembly.Location) | Select-Object -Unique
Add-Type -ReferencedAssemblies $refs -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Automation;

public static class IsoGui {
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int l, t, r, b; }
    [StructLayout(LayoutKind.Sequential)] struct GuiThread {
        public uint size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public Rect caretRect;
    }
    [StructLayout(LayoutKind.Sequential)] struct Keyboard {
        public ushort virtualKey, scan;
        public uint flags, time;
        public UIntPtr extra;
    }
    [StructLayout(LayoutKind.Explicit, Size = 32)] struct Payload {
        [FieldOffset(0)] public Keyboard keyboard;
    }
    [StructLayout(LayoutKind.Sequential)] struct Input {
        public uint type;
        public Payload data;
    }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiThread info);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr handle);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int kind, StringBuilder result, int bytes, out int needed);
    public static string InputDesktop() {
        var handle = OpenInputDesktop(0, false, 1);
        if (handle == IntPtr.Zero) return "error:" + Marshal.GetLastWin32Error();
        try {
            var name = new StringBuilder(256);
            int needed;
            return GetUserObjectInformation(handle, 2, name, 512, out needed) ? name.ToString() : "unnamed";
        } finally { CloseDesktop(handle); }
    }

    public static Task InvokeOwned(IntPtr button, int ownPid) {
        return Task.Run(() => {
            var element = AutomationElement.FromHandle(button);
            if (element.Current.ProcessId != ownPid) throw new InvalidOperationException("Unexpected UIA element owner.");
            ((InvokePattern)element.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
        });
    }

    public static string SendIntoOwnedForeground(IntPtr form, IntPtr editor, int ownPid) {
        int owner, editOwner;
        var desktop = InputDesktop();
        var thread = GetWindowThreadProcessId(form, out owner);
        GetWindowThreadProcessId(editor, out editOwner);
        if (IntPtr.Size != 8 || owner != ownPid || editOwner != ownPid || thread == 0 ||
            desktop.StartsWith("error:", StringComparison.Ordinal) || GetForegroundWindow() != form)
            return "skipped: no confirmed input desktop and owned foreground";
        var gui = new GuiThread { size = (uint)Marshal.SizeOf(typeof(GuiThread)) };
        if (!GetGUIThreadInfo(thread, ref gui) || gui.focus != editor || GetForegroundWindow() != form)
            return "skipped: the owned editor did not retain input focus";
        var down = new Input { type = 1, data = new Payload { keyboard = new Keyboard { scan = 81, flags = 4 } } };
        var up = new Input { type = 1, data = new Payload { keyboard = new Keyboard { scan = 81, flags = 6 } } };
        uint result = SendInput(2, new[]{down,up}, Marshal.SizeOf(typeof(Input)));
        return "inserted=" + result + " error=" + (result == 2 ? 0 : Marshal.GetLastWin32Error());
    }
}
'@
function Pump([int]$Milliseconds) {
    $until = [Diagnostics.Stopwatch]::StartNew()
    while ($until.ElapsedMilliseconds -lt $Milliseconds) {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    }
}

$form = [Windows.Forms.Form]::new()
$form.Text = "Forsion P6 synthetic $($Receipt.marker)"
$form.Width = 320
$form.Height = 185
$form.BackColor = [Drawing.Color]::FromArgb(210,45,94)
$form.StartPosition = 'Manual'
$form.Top = 0
$form.Left = 0
$button = [Windows.Forms.Button]::new()
$button.Text = 'P6 fixture action'
$button.AccessibleName = 'P6 fixture action'
$button.SetBounds(16, 16, 144, 30)
$editor = [Windows.Forms.TextBox]::new()
$editor.SetBounds(16, 65, 145, 25)
$script:clicks = 0
$button.add_Click({ $script:clicks++ })
$form.Controls.Add($button)
$form.Controls.Add($editor)

function BridgeRequest($Process, $Message) {
    $Process.StandardInput.WriteLine(($Message | ConvertTo-Json -Compress -Depth 6))
    $Process.StandardInput.Flush()
    $line = $Process.StandardOutput.ReadLineAsync()
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (!$line.IsCompleted -and $clock.ElapsedMilliseconds -lt 3500) { Pump 35 }
    if (!$line.IsCompleted) { throw "$($Message.cmd) did not reply." }
    $line.Result | ConvertFrom-Json
}
function MatchingPixels([Drawing.Bitmap]$Bitmap) {
    $hits = 0
    for ($y=0; $y -lt $Bitmap.Height; $y+=12) {
        for ($x=0; $x -lt $Bitmap.Width; $x+=12) {
            $pixel = $Bitmap.GetPixel($x,$y)
            if ([Math]::Abs($pixel.R-210) -lt 30 -and [Math]::Abs($pixel.G-45) -lt 30 -and
                [Math]::Abs($pixel.B-94) -lt 30) { $hits++ }
        }
    }
    $hits
}

try {
    $form.Show()
    Pump 300
    $Receipt.window = $form.Handle.ToInt64()
    $Receipt.foreground = [IsoGui]::GetForegroundWindow().ToInt64()
    $Receipt.inputDesktop = [IsoGui]::InputDesktop()
    $bridge = Join-Path $PSScriptRoot 'windows-bridge.exe'
    if (Test-Path -LiteralPath $bridge -PathType Leaf) {
        $process = $null
        try {
            $launch = [Diagnostics.ProcessStartInfo]::new($bridge)
            $launch.UseShellExecute = $false
            $launch.CreateNoWindow = $true
            $launch.RedirectStandardInput = $true
            $launch.RedirectStandardOutput = $true
            $process = [Diagnostics.Process]::Start($launch)
            $root = BridgeRequest $process @{ protocolVersion=4; id='root'; cmd='listRoots'; args=@{ pid=$PID } }
            $rows = @($root.result.roots)
            $owned = @($rows | Where-Object { $_.windowId -eq $Receipt.window -and $_.pid -eq $PID })
            if ($owned.Count -ne 1) {
                $Receipt.bridge = @{ status='fixture window was not discoverable'; roots=$owned.Count; error=$root.error }
            } else {
                $look = BridgeRequest $process @{ protocolVersion=4; id='look'; cmd='look'
                    args=@{ rootRef=$owned[0].rootRef; includeImage=$true; readText='never' } }
                $encoded = $look.result.image.jpegBase64
                if ($encoded) {
                    $stream = [IO.MemoryStream]::new([Convert]::FromBase64String($encoded))
                    try {
                        $bitmap = [Drawing.Bitmap]::new($stream)
                        try {
                            $Receipt.bridge = @{ status='returned image'; width=$bitmap.Width; height=$bitmap.Height;
                                markerPixels=MatchingPixels $bitmap }
                        } finally { $bitmap.Dispose() }
                    } finally { $stream.Dispose() }
                } else {
                    $Receipt.bridge = @{ status='returned no image'; error=$look.error; notes=$look.result.captureUnavailable }
                }
            }
        } catch { $Receipt.bridge = @{ status='error'; detail=$_.Exception.Message } }
        finally { if ($process) { if (!$process.HasExited) { $process.Kill(); $process.WaitForExit(2000) | Out-Null }; $process.Dispose() } }
    } else { $Receipt.bridge = @{ status='helper not present in test staging' } }

    $bitmap = [Drawing.Bitmap]::new($form.Width,$form.Height)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $dc = $graphics.GetHdc()
    try { $printed = [IsoGui]::PrintWindow($form.Handle,$dc,2) }
    finally { $graphics.ReleaseHdc($dc); $graphics.Dispose() }
    try { $Receipt.printWindow = @{ returned=$printed; markerPixels=MatchingPixels $bitmap } }
    finally { $bitmap.Dispose() }

    try {
        $invoke = [IsoGui]::InvokeOwned($button.Handle,$PID)
        $clock = [Diagnostics.Stopwatch]::StartNew()
        while (!$invoke.IsCompleted -and $clock.ElapsedMilliseconds -lt 3500) { Pump 30 }
        if (!$invoke.IsCompleted) { throw 'UIA request timed out.' }
        $invoke.GetAwaiter().GetResult()
        Pump 150
        $Receipt.uia = @{ returned=$true; clicks=$script:clicks }
    } catch { $Receipt.uia = @{ returned=$false; clicks=$script:clicks; error=$_.Exception.Message } }

    $editor.Focus() | Out-Null
    $Receipt.sendInput = @{ outcome=[IsoGui]::SendIntoOwnedForeground($form.Handle,$editor.Handle,$PID) }
    Pump 200
    $Receipt.sendInput.text = $editor.Text
} catch { $Receipt.guiFailure = $_.ToString() }
finally { $form.Close(); $form.Dispose() }

