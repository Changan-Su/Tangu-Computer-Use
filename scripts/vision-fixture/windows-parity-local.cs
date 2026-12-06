using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

public sealed class WindowsParityLocalFixture : Form {
    [ComImport, Guid("a5cd92ff-29be-454c-8d04-d82879fb3f1b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IVirtualDesktopManager {
        [PreserveSig] int IsWindowOnCurrentVirtualDesktop(IntPtr window, [MarshalAs(UnmanagedType.Bool)] out bool current);
        [PreserveSig] int GetWindowDesktopId(IntPtr window, out Guid id);
        [PreserveSig] int MoveWindowToDesktop(IntPtr window, ref Guid id);
    }

    [StructLayout(LayoutKind.Sequential)]
    struct NativeRect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateWindowEx(int extendedStyle, string cls, string text, int style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr module, IntPtr parameter);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out NativeRect rect);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    readonly ListBox rows = new ListBox();
    IntPtr button;
    int presses;
    readonly IVirtualDesktopManager desktop;
    Guid original, destination;
    bool moved;
    string failure;
    readonly IntPtr originalForeground;
    const string OcrLabel = "WINDOW CAPTURE 428";

    WindowsParityLocalFixture(IVirtualDesktopManager desktop) {
        this.desktop = desktop;
        originalForeground = GetForegroundWindow();
        Text = "CU dedicated no-activation parity fixture";
        StartPosition = FormStartPosition.Manual;
        Location = new Point(-12000, -12000);
        ClientSize = new Size(570, 352);
        Opacity = 0;
        BackColor = Color.FromArgb(15, 86, 164);
        rows.SetBounds(28, 112, 210, 168);
        for (int i = 0; i < 50; ++i) rows.Items.Add("Test list item " + i);
        Controls.Add(rows);
        Paint += (sender, args) => {
            using (var font = new Font("Arial", 27, FontStyle.Bold, GraphicsUnit.Pixel))
                args.Graphics.DrawString(OcrLabel, font, Brushes.White, 26, 28);
        };
    }

    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get {
            var value = base.CreateParams;
            value.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE.
            return value;
        }
    }
    protected override void OnHandleCreated(EventArgs args) {
        base.OnHandleCreated(args);
        button = CreateWindowEx(0, "Button", "Fixture scoping button", 0x50010000,
            270, 112, 210, 42, Handle, new IntPtr(9021), IntPtr.Zero, IntPtr.Zero);
        if (button == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    protected override void WndProc(ref Message message) {
        if (message.Msg == 0x0111 && message.LParam == button && button != IntPtr.Zero &&
            message.WParam.ToInt64() == 9021) presses++;
        base.WndProc(ref message);
    }

    static int[] Rect(IntPtr window) {
        NativeRect rect;
        if (!GetWindowRect(window, out rect)) throw new InvalidOperationException("Missing fixture bounds");
        return new int[] { rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top };
    }
    void MoveUnactivated() {
        Marshal.ThrowExceptionForHR(desktop.GetWindowDesktopId(Handle, out original));
        using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops")) {
            var guids = key == null ? null : key.GetValue("VirtualDesktopIDs") as byte[];
            if (guids == null) throw new InvalidOperationException("Existing Windows virtual desktop IDs are unavailable");
            for (int offset = 0; offset + 16 <= guids.Length; offset += 16) {
                var bytes = new byte[16];
                Array.Copy(guids, offset, bytes, 0, 16);
                var candidate = new Guid(bytes);
                if (candidate == original) continue;
                destination = candidate;
                break;
            }
        }
        if (original == Guid.Empty || destination == Guid.Empty || destination == original)
            throw new InvalidOperationException("Two existing Windows virtual desktops are required");
        Marshal.ThrowExceptionForHR(desktop.MoveWindowToDesktop(Handle, ref destination));
        moved = true;
        bool current;
        Marshal.ThrowExceptionForHR(desktop.IsWindowOnCurrentVirtualDesktop(Handle, out current));
        if (current) throw new InvalidOperationException("Moved fixture is still marked on the current desktop");
        Location = new Point(80, 90);
        Opacity = 1;
        Refresh();
    }
    object Snapshot(bool complete) {
        bool current;
        Guid currentId;
        var currentResult = desktop.IsWindowOnCurrentVirtualDesktop(Handle, out current);
        var idResult = desktop.GetWindowDesktopId(Handle, out currentId);
        return new {
            complete = complete, failure = failure, moved = moved, hwnd = Handle.ToInt64(),
            pid = System.Diagnostics.Process.GetCurrentProcess().Id, originalDesktop = original,
            destinationDesktop = destination, currentDesktop = currentId, current = current,
            currentResult = currentResult, idResult = idResult, foreground = GetForegroundWindow().ToInt64(),
            originalForeground = originalForeground.ToInt64(), clicks = presses, top = rows.TopIndex,
            list = Rect(rows.Handle), button = Rect(button),
        };
    }

    public static void Run(string stateFile, string stopFile) {
        SetProcessDPIAware();
        var manager = (IVirtualDesktopManager)Activator.CreateInstance(Type.GetTypeFromCLSID(
            new Guid("aa509086-5ca9-4c25-8f95-589d3c07b48a"), true));
        using (var fixture = new WindowsParityLocalFixture(manager))
        using (var timer = new Timer { Interval = 140 }) {
            var json = new JavaScriptSerializer();
            bool initialized = false;
            var stopAt = DateTime.UtcNow.AddSeconds(85);
            Action<bool> save = complete => {
                try { File.WriteAllText(stateFile, json.Serialize(fixture.Snapshot(complete))); }
                catch (IOException) {}
            };
            timer.Tick += (sender, args) => {
                if (File.Exists(stopFile) || DateTime.UtcNow > stopAt) {
                    if (fixture.moved) {
                        fixture.Opacity = 0;
                        fixture.Location = new Point(-12000, -12000);
                        Guid original = fixture.original;
                        int restored = manager.MoveWindowToDesktop(fixture.Handle, ref original);
                        if (restored < 0) fixture.failure = "Return to original desktop failed: 0x" + restored.ToString("X8");
                    }
                    save(true);
                    fixture.Close();
                    return;
                }
                if (!initialized) {
                    initialized = true;
                    try { fixture.MoveUnactivated(); }
                    catch (Exception ex) { fixture.failure = ex.ToString(); }
                }
                save(false);
            };
            fixture.Shown += (sender, args) => timer.Start();
            Application.Run(fixture);
        }
        Marshal.ReleaseComObject(manager);
    }
}
