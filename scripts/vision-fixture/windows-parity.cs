using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

public static class WindowsParityFixture {
    [ComImport, Guid("a5cd92ff-29be-454c-8d04-d82879fb3f1b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IVirtualDesktopManager {
        [PreserveSig] int IsWindowOnCurrentVirtualDesktop(IntPtr window, [MarshalAs(UnmanagedType.Bool)] out bool current);
        [PreserveSig] int GetWindowDesktopId(IntPtr window, out Guid id);
        [PreserveSig] int MoveWindowToDesktop(IntPtr window, ref Guid id);
    }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder buffer, int capacity);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, IntPtr pid);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint first, uint second, bool attach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(uint pid);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    // Test setup, not the user: the helper's own mark (touches.rs OWN_INPUT) keeps it from making observations out of date.
    static readonly UIntPtr Setup = new UIntPtr(0x54435531);

    [StructLayout(LayoutKind.Sequential)]
    struct NativeRect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateWindowEx(int extendedStyle, string cls, string text, int style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr module, IntPtr parameter);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out NativeRect rect);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr SendMessage(IntPtr hwnd, int message, IntPtr wparam, IntPtr lparam);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref Point point);

    sealed class DoubleClickCanvas : Panel {
        public DoubleClickCanvas() { SetStyle(ControlStyles.StandardClick | ControlStyles.StandardDoubleClick, true); }
    }

    sealed class Probe : Form {
        public readonly TextBox Input = new TextBox();
        public readonly Button Action = new Button();
        public readonly Panel Canvas = new DoubleClickCanvas();
        public readonly ListBox List = new ListBox();
        public int Clicks, Shortcuts, Down, HeldMoves, Up, Wheel, Doubles, Rights, NativeClicks;
        IntPtr nativeButton, lifecycleEdit;
        public Point Last;
        readonly List<int[]> heldPath = new List<int[]>();
        public System.Action OnFirstHeldMove;
        bool held;
        readonly Color color;
        readonly bool noActivate;
        readonly bool lifecycle;

        public Probe(string id, Color color, bool noActivate = false, bool lifecycle = false) {
            this.color = color;
            this.noActivate = noActivate;
            this.lifecycle = lifecycle;
            Text = "Forsion CU Parity " + id;
            StartPosition = FormStartPosition.Manual;
            Location = new Point(58, 66);
            ClientSize = new Size(590, 395);
            KeyPreview = true;
            Input.Text = "initial-" + id;
            Input.AccessibleName = "Parity input " + id;
            Input.SetBounds(190, 20, 315, 34);
            Action.Text = "Parity button " + id;
            Action.AccessibleName = Action.Text;
            Action.SetBounds(22, 20, 145, 34);
            Action.Click += (s, e) => Clicks++;
            Canvas.AccessibleName = "Parity canvas " + id;
            Canvas.SetBounds(217, 75, 341, 278);
            Canvas.BackColor = color;
            Canvas.TabStop = true;
            Canvas.MouseDown += (s, e) => {
                if (e.Button != MouseButtons.Left) return;
                Down++;
                heldPath.Clear();
                held = true;
                Canvas.Capture = true;
            };
            Canvas.MouseMove += (s, e) => {
                if (held && (e.Button & MouseButtons.Left) != 0) {
                    HeldMoves++;
                    if (heldPath.Count < 160) heldPath.Add(new int[] { e.Location.X, e.Location.Y });
                    var callback = OnFirstHeldMove;
                    OnFirstHeldMove = null;
                    if (callback != null) callback();
                }
            };
            Canvas.MouseUp += (s, e) => {
                if (e.Button == MouseButtons.Right) Rights++;
                if (e.Button != MouseButtons.Left) return;
                Up++;
                held = false;
                Last = e.Location;
                Canvas.Capture = false;
            };
            Canvas.MouseDoubleClick += (s, e) => { if (e.Button == MouseButtons.Left) Doubles++; };
            List.AccessibleName = "Parity rows " + id;
            List.SetBounds(22, 75, 173, 278);
            for (int index = 0; index < 55; index++) List.Items.Add("Parity row " + index);
            List.MouseWheel += (s, e) => Wheel += e.Delta;
            KeyDown += (s, e) => { if (e.Control && e.Shift && e.KeyCode == Keys.K) Shortcuts++; };
            if (!lifecycle) Controls.Add(Input);
            Controls.AddRange(new Control[] { Action, Canvas, List });
        }

        protected override bool ShowWithoutActivation { get { return noActivate; } }
        protected override CreateParams CreateParams {
            get {
                var parameters = base.CreateParams;
                if (noActivate) parameters.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE.
                return parameters;
            }
        }

        protected override void OnHandleCreated(EventArgs e) {
            base.OnHandleCreated(e);
            const int ChildVisibleTabstop = 0x50010000;
            nativeButton = CreateWindowEx(0, "Button", "Fixed Win32 button", ChildVisibleTabstop,
                25, 354, 169, 30, Handle, new IntPtr(9021), IntPtr.Zero, IntPtr.Zero);
            if (nativeButton == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            if (lifecycle) {
                lifecycleEdit = CreateWindowEx(0x200, "Edit", "0123456789ABCDEFGHIJKLMNOPQRST", ChildVisibleTabstop,
                    197, 20, 311, 31, Handle, new IntPtr(9022), IntPtr.Zero, IntPtr.Zero);
                if (lifecycleEdit == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
        }

        protected override void WndProc(ref Message message) {
            if (message.Msg == 0x0111 && message.LParam == nativeButton && nativeButton != IntPtr.Zero &&
                message.WParam.ToInt64() == 9021) NativeClicks++; // WM_COMMAND with BN_CLICKED.
            base.WndProc(ref message);
        }

        int[] NativeButtonRect() {
            NativeRect rect;
            if (!GetWindowRect(nativeButton, out rect)) throw new InvalidOperationException("Missing native Button bounds");
            return new int[] { rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top };
        }

        int[] Rect(Control control) {
            var origin = control.PointToScreen(Point.Empty);
            return new int[] { origin.X, origin.Y, control.Width, control.Height };
        }

        int[] EditPoint(int index) {
            long value = SendMessage(lifecycleEdit, 0xd6, new IntPtr(index), IntPtr.Zero).ToInt64(); // EM_POSFROMCHAR.
            var point = new Point((short)value, (short)(value >> 16) + 3);
            if (value == -1 || !ClientToScreen(lifecycleEdit, ref point))
                throw new InvalidOperationException("Missing lifecycle Edit position");
            return new[] { point.X, point.Y };
        }

        public object Snapshot(IVirtualDesktopManager desktop) {
            bool current = false;
            Guid id = Guid.Empty;
            int currentResult = desktop == null ? -1 : desktop.IsWindowOnCurrentVirtualDesktop(Handle, out current);
            int idResult = desktop == null ? -1 : desktop.GetWindowDesktopId(Handle, out id);
            return new {
                hwnd = Handle.ToInt64(), visible = IsWindowVisible(Handle), desktopId = id.ToString(), current = current,
                currentResult = currentResult, idResult = idResult, input = Input.Text,
                clicks = Clicks, shortcut = Shortcuts, down = Down, heldMoves = HeldMoves, up = Up,
                doubles = Doubles, rights = Rights, heldPath = heldPath.ToArray(),
                mouseCapture = Canvas.Capture, last = new int[] { Last.X, Last.Y },
                wheel = Wheel, top = List.TopIndex, inputFocused = Input.Focused,
                nativeClicks = NativeClicks, nativeButton = NativeButtonRect(),
                canvas = Rect(Canvas), button = Rect(Action), inputBox = lifecycle ? null : Rect(Input), list = Rect(List),
                selection = lifecycle ? SendMessage(lifecycleEdit, 0xb0, IntPtr.Zero, IntPtr.Zero).ToInt64() : 0L,
                editPath = lifecycle ? new[] { EditPoint(2), EditPoint(12), EditPoint(5) } : null,
                marker = new int[] { color.R, color.G, color.B },
            };
        }
    }

    static void Key(byte key, bool up) {
        uint flags = up ? 2u : 0u;
        if (key == 0x5B || key == 0x25 || key == 0x27) flags |= 1u; // Extended Win and arrow keys.
        keybd_event(key, 0, flags, Setup);
    }
    static void Shortcut(params byte[] keys) {
        foreach (byte key in keys) Key(key, false);
        for (int index = keys.Length - 1; index >= 0; index--) Key(keys[index], true);
    }
    static void Activate(Probe probe) {
        // On the dedicated runner, allow ordinary foreground transfer to owned windows.
        ShowWindow(probe.Handle, 9); // SW_RESTORE
        Shortcut(0x12, 0x87);
        Thread.Sleep(45);
        uint own = GetCurrentThreadId(), foreground = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero);
        bool attached = foreground != 0 && own != foreground && AttachThreadInput(own, foreground, true);
        try {
            SetForegroundWindow(probe.Handle);
            probe.Activate();
        } finally {
            if (attached) AttachThreadInput(own, foreground, false);
        }
        probe.ActiveControl = probe.Input;
        AllowSetForegroundWindow(0xffffffff);
    }
    static bool IsDown(int key) { return (GetAsyncKeyState(key) & 0x8000) != 0; }

    static Guid AdditionalDesktop(Guid current) {
        using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops")) {
            var bytes = key == null ? null : key.GetValue("VirtualDesktopIDs") as byte[];
            if (bytes == null) return Guid.Empty;
            for (int offset = 0; offset + 16 <= bytes.Length; offset += 16) {
                var value = new byte[16];
                Array.Copy(bytes, offset, value, 0, value.Length);
                var guid = new Guid(value);
                if (guid != current) return guid;
            }
            return Guid.Empty;
        }
    }

    public static void RunLifecycle(string state, string command) {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        const string title = "Same-title Windows lifecycle fixture";
        var active = new Probe("Splash", Color.FromArgb(185, 68, 44), true, true) { Text = title };
        Probe popup = null;
        IVirtualDesktopManager desktop = null;
        Guid original = Guid.Empty, other = Guid.Empty;
        string desktopError = null, error = null;
        int serial = 0;
        var json = new JavaScriptSerializer();
        var foreground = GetForegroundWindow().ToInt64();
        try {
            active.Show();
            try {
                desktop = (IVirtualDesktopManager)Activator.CreateInstance(Type.GetTypeFromCLSID(
                    new Guid("aa509086-5ca9-4c25-8f95-589d3c07b48a"), true));
                Marshal.ThrowExceptionForHR(desktop.GetWindowDesktopId(active.Handle, out original));
                other = AdditionalDesktop(original);
            } catch (Exception problem) { desktopError = problem.Message; }
            using (var timer = new System.Windows.Forms.Timer { Interval = 45 }) {
                timer.Tick += (sender, args) => {
                    string update = null;
                    try { if (File.Exists(command)) update = File.ReadAllText(command); } catch (IOException) {}
                    if (update != null) {
                        var fields = update.Split(new[] { ':' }, 2);
                        int next;
                        if (fields.Length == 2 && Int32.TryParse(fields[0], out next) && next > serial) {
                            serial = next;
                            error = null;
                            try {
                                switch (fields[1]) {
                                    case "show-main":
                                        var main = new Probe("Main", Color.FromArgb(19, 132, 214), true, true) { Text = title };
                                        main.Show();
                                        active.Close();
                                        active = main;
                                        break;
                                    case "show-same-title-popup":
                                        popup = new Probe("Popup", Color.FromArgb(218, 24, 124), true, true) { Text = title };
                                        popup.Show(active);
                                        break;
                                    case "close-popup": popup.Dispose(); popup = null; break;
                                    case "move-main": active.Left += 170; active.Top += 60; break;
                                    case "park-main": Marshal.ThrowExceptionForHR(desktop.MoveWindowToDesktop(active.Handle, ref other)); break;
                                    case "return-main": Marshal.ThrowExceptionForHR(desktop.MoveWindowToDesktop(active.Handle, ref original)); break;
                                    case "quit": Application.ExitThread(); return;
                                    default: throw new InvalidOperationException("Unknown lifecycle command: " + fields[1]);
                                }
                            } catch (Exception problem) { error = problem.ToString(); }
                        }
                    }
                    var snapshot = new { pid = System.Diagnostics.Process.GetCurrentProcess().Id, serial, error, desktopError,
                        foreground = GetForegroundWindow().ToInt64(), originalForeground = foreground,
                        a = active.Snapshot(desktop), b = popup == null ? null : popup.Snapshot(desktop),
                        other = other != Guid.Empty, leftDown = IsDown(1) };
                    try { File.WriteAllText(state, json.Serialize(snapshot)); } catch (IOException) {}
                };
                timer.Start();
                Application.Run();
            }
        } finally {
            if (popup != null) popup.Dispose();
            active.Dispose();
            if (desktop != null) Marshal.ReleaseComObject(desktop);
        }
    }

    public static void Run(string state, string command, bool useDesktops) {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        IVirtualDesktopManager desktop = null;
        string desktopError = null;
        if (useDesktops) {
            try {
                desktop = (IVirtualDesktopManager)Activator.CreateInstance(Type.GetTypeFromCLSID(
                    new Guid("aa509086-5ca9-4c25-8f95-589d3c07b48a"), true));
            } catch (Exception e) { desktopError = e.ToString(); }
        }
        var a = new Probe("Alpha", Color.FromArgb(19, 132, 214));
        Probe b = null;
        Probe c = null;
        Form details = null;
        var lastSerial = 0;
        string currentError = null;
        int steals = 0;
        long stolenTo = 0;
        var json = new JavaScriptSerializer();
        using (var timer = new System.Windows.Forms.Timer { Interval = 35 }) {
            timer.Tick += (s, e) => {
                string update = null;
                try { if (File.Exists(command)) update = File.ReadAllText(command); }
                catch (IOException) {}
                if (update != null) {
                    var fields = update.Split(new[] { ':' }, 2);
                    int serial;
                    if (fields.Length == 2 && Int32.TryParse(fields[0], out serial) && serial > lastSerial) {
                        lastSerial = serial;
                        currentError = null;
                        try {
                            switch (fields[1]) {
                                case "focus-a": Activate(a); break;
                                case "arm-details":
                                    a.Action.Click += (sender, args) => {
                                        details = new Form { Text = "CU details from Alpha" };
                                        details.Show(a);
                                    };
                                    break;
                                case "focus-b": Activate(b); break;
                                case "move-a": a.Left += 180; a.Top += 90; break;
                                case "restore-a": a.Location = new Point(58, 66); break;
                                case "steal-on-held-move":
                                    a.OnFirstHeldMove = () => {
                                        Activate(b);
                                        steals++;
                                        stolenTo = GetForegroundWindow().ToInt64();
                                    };
                                    break;
                                case "new-desktop": Shortcut(0x5B, 0x11, 0x44); break;
                                case "switch-left": Shortcut(0x5B, 0x11, 0x25); break;
                                case "switch-right": Shortcut(0x5B, 0x11, 0x27); break;
                                case "close-desktop": Shortcut(0x5B, 0x11, 0x73); break;
                                case "show-b":
                                    b = new Probe("Beta", Color.FromArgb(218, 24, 124));
                                    b.Show();
                                    Activate(b);
                                    break;
                                case "show-noactivate":
                                    c = new Probe("Gamma", Color.FromArgb(24, 158, 70), true);
                                    c.Show();
                                    Activate(b);
                                    break;
                                case "quit": Application.ExitThread(); return;
                                default: throw new InvalidOperationException("Unknown command: " + fields[1]);
                            }
                        } catch (Exception ex) { currentError = ex.ToString(); }
                    }
                }
                var foreground = GetForegroundWindow();
                var foregroundClass = new StringBuilder(260);
                GetClassName(foreground, foregroundClass, foregroundClass.Capacity);
                var snapshot = new {
                    pid = System.Diagnostics.Process.GetCurrentProcess().Id,
                    serial = lastSerial, foreground = foreground.ToInt64(), foregroundClass = foregroundClass.ToString(),
                    shell = GetShellWindow().ToInt64(),
                    details = details == null ? 0L : details.Handle.ToInt64(),
                    a = a.Snapshot(desktop), b = b == null ? null : b.Snapshot(desktop), c = c == null ? null : c.Snapshot(desktop),
                    desktopError = desktopError, error = currentError, steals = steals, stolenTo = stolenTo,
                    leftDown = IsDown(0x01), controlDown = IsDown(0x11), shiftDown = IsDown(0x10),
                };
                try { File.WriteAllText(state, json.Serialize(snapshot)); }
                catch (IOException) {}
            };
            a.Shown += (s, e) => { Activate(a); timer.Start(); };
            Application.Run(a);
        }
        if (c != null) c.Dispose();
        if (b != null) b.Dispose();
        if (desktop != null) Marshal.ReleaseComObject(desktop);
    }
}
