using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public sealed class WindowsSelectionDragFixture : Form {
    const int EditGetSelection = 0xb0, EditSetSelection = 0xb1, EditPositionFromChar = 0xd6;
    const string FixtureText = "0123456789ABCDEFGHIJ\r\nabcdefghijklmnopqrst";

    [StructLayout(LayoutKind.Sequential)]
    struct PointNative { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    struct CallWndMessage { public IntPtr LParam, WParam; public uint Message; public IntPtr Window; }
    [StructLayout(LayoutKind.Sequential)]
    struct GuiThreadInfo {
        public uint Size, Flags;
        public IntPtr Active, Focus, Capture, MenuOwner, MoveSize, Caret;
        public int CaretLeft, CaretTop, CaretRight, CaretBottom;
    }
    delegate IntPtr HookProc(int code, IntPtr wparam, IntPtr lparam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateWindowEx(uint extendedStyle, string cls, string title, uint style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr parameter);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr wparam, IntPtr lparam);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(PointNative point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window, ref PointNative point);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out PointNative point);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr SetWindowsHookEx(int kind, HookProc callback, IntPtr module, uint thread);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wparam, IntPtr lparam);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly List<object> writes = new List<object>();
    readonly string directory;
    IntPtr edit, secondEdit, hook;
    HookProc callback;
    int mouseMessages, secondEditWrites, failAt = -1;
    bool moved;

    WindowsSelectionDragFixture(string directory, string title, Rectangle bounds, bool topmost) {
        this.directory = directory;
        Text = title;
        StartPosition = FormStartPosition.Manual;
        Bounds = bounds;
        TopMost = topmost;
        BackColor = topmost ? Color.DarkOrange : Color.CornflowerBlue;
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get {
            var value = base.CreateParams;
            value.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE.
            return value;
        }
    }
    void CreateEdits() {
        // Two real Unicode system Edit controls, with no subclass or input handler.
        edit = CreateWindowEx(0x200, "Edit", FixtureText, 0x50000104, 26, 24, 345, 108,
            Handle, new IntPtr(501), IntPtr.Zero, IntPtr.Zero);
        secondEdit = CreateWindowEx(0x200, "Edit", "Independent Edit control", 0x50000104, 26, 160, 345, 80,
            Handle, new IntPtr(502), IntPtr.Zero, IntPtr.Zero);
        if (edit == IntPtr.Zero || secondEdit == IntPtr.Zero)
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        callback = Trace;
        hook = SetWindowsHookEx(4, callback, IntPtr.Zero, GetCurrentThreadId()); // WH_CALLWNDPROC.
        if (hook == IntPtr.Zero)
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    IntPtr Trace(int code, IntPtr wparam, IntPtr lparam) {
        if (code >= 0) {
            var msg = (CallWndMessage)Marshal.PtrToStructure(lparam, typeof(CallWndMessage));
            if (msg.Message == EditSetSelection && msg.Window == edit) {
                writes.Add(new {
                    anchor = msg.WParam.ToInt64(), end = msg.LParam.ToInt64(),
                    foreground = GetForegroundWindow().ToInt64(), buttonHeld = GetAsyncKeyState(1) < 0,
                });
                if (writes.Count == failAt) Thread.Sleep(1100);
            }
            if (msg.Message == EditSetSelection && msg.Window == secondEdit) secondEditWrites++;
            if (msg.Message >= 0x200 && msg.Message <= 0x209) mouseMessages++;
        }
        return CallNextHookEx(hook, code, wparam, lparam);
    }
    PointNative CharPoint(IntPtr control, int index) {
        long packed = SendMessage(control, EditPositionFromChar, new IntPtr(index), IntPtr.Zero).ToInt64();
        if (packed == -1) throw new InvalidOperationException("Cannot locate fixture text");
        var point = new PointNative { X = (short)packed, Y = (short)(packed >> 16) + 4 };
        if (!ClientToScreen(control, ref point)) throw new InvalidOperationException("Cannot locate fixture client");
        return point;
    }
    object PointInfo(PointNative point) {
        return new { x = point.X, y = point.Y, hit = GetAncestor(WindowFromPoint(point), 2).ToInt64() };
    }
    void Publish(WindowsSelectionDragFixture cover) {
        uint selection = (uint)SendMessage(edit, EditGetSelection, IntPtr.Zero, IntPtr.Zero).ToInt64();
        var gui = new GuiThreadInfo { Size = (uint)Marshal.SizeOf(typeof(GuiThreadInfo)) };
        if (!GetGUIThreadInfo(GetCurrentThreadId(), ref gui)) throw new InvalidOperationException("Cannot read fixture input state");
        PointNative cursor;
        if (!GetCursorPos(out cursor)) throw new InvalidOperationException("Cannot read cursor");
        var state = new {
            pid = Process.GetCurrentProcess().Id, hwnd = Handle.ToInt64(), cover = cover.Handle.ToInt64(),
            foreground = GetForegroundWindow().ToInt64(), focus = gui.Focus.ToInt64(), capture = gui.Capture.ToInt64(),
            buttonHeld = GetAsyncKeyState(1) < 0, cursor = new[] { cursor.X, cursor.Y },
            points = new[] { PointInfo(CharPoint(edit, 2)), PointInfo(CharPoint(edit, 30)),
                PointInfo(CharPoint(edit, 8)), PointInfo(CharPoint(secondEdit, 3)),
                PointInfo(CharPoint(edit, 37)) },
            selection = new[] { selection & 65535, selection >> 16 },
            writes, mouseMessages, secondEditWrites, moved, failAt,
        };
        string file = Path.Combine(directory, "state.json"), temp = file + ".tmp";
        File.WriteAllText(temp, json.Serialize(state));
        if (File.Exists(file)) File.Replace(temp, file, null);
        else File.Move(temp, file);
    }
    public static void Run(string directory) {
        SetProcessDPIAware();
        var screen = Screen.PrimaryScreen.WorkingArea;
        var bounds = new Rectangle(screen.Left + 70, screen.Top + 100, 420, 322);
        using (var target = new WindowsSelectionDragFixture(directory, "Background Edit selection target", bounds, false))
        using (var cover = new WindowsSelectionDragFixture(directory, "Background Edit selection cover",
            Rectangle.Inflate(bounds, 24, 24), true))
        using (var timer = new System.Windows.Forms.Timer { Interval = 45 }) {
            target.Show();
            target.CreateEdits();
            cover.Show();
            timer.Tick += (sender, args) => {
                if (File.Exists(Path.Combine(directory, "stop"))) { Application.ExitThread(); return; }
                if (!target.moved && File.Exists(Path.Combine(directory, "move"))) {
                    target.Left += 12;
                    target.moved = true;
                }
                if (target.failAt == -1 && File.Exists(Path.Combine(directory, "interrupt")))
                    target.failAt = target.writes.Count + 2;
                target.Publish(cover);
            };
            timer.Start();
            try { Application.Run(); }
            finally { if (target.hook != IntPtr.Zero) UnhookWindowsHookEx(target.hook); }
        }
    }
}
