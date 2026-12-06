using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public static class WindowsParityFixture {
    [ComImport, Guid("a5cd92ff-29be-454c-8d04-d82879fb3f1b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IVirtualDesktopManager {
        [PreserveSig] int IsWindowOnCurrentVirtualDesktop(IntPtr window, [MarshalAs(UnmanagedType.Bool)] out bool current);
        [PreserveSig] int GetWindowDesktopId(IntPtr window, out Guid id);
    }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(uint pid);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);

    sealed class DoubleClickCanvas : Panel {
        public DoubleClickCanvas() { SetStyle(ControlStyles.StandardClick | ControlStyles.StandardDoubleClick, true); }
    }

    sealed class Probe : Form {
        public readonly TextBox Input = new TextBox();
        public readonly Button Action = new Button();
        public readonly Panel Canvas = new DoubleClickCanvas();
        public readonly ListBox List = new ListBox();
        public int Clicks, Shortcuts, Down, HeldMoves, Up, Wheel, Doubles, Rights;
        public Point Last;
        public System.Action OnFirstHeldMove;
        bool held;
        readonly Color color;

        public Probe(string id, Color color) {
            this.color = color;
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
                held = true;
                Canvas.Capture = true;
            };
            Canvas.MouseMove += (s, e) => {
                if (held && (e.Button & MouseButtons.Left) != 0) {
                    HeldMoves++;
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
            Controls.AddRange(new Control[] { Input, Action, Canvas, List });
        }

        int[] Rect(Control control) {
            var origin = control.PointToScreen(Point.Empty);
            return new int[] { origin.X, origin.Y, control.Width, control.Height };
        }

        public object Snapshot(IVirtualDesktopManager desktop) {
            bool current = false;
            Guid id = Guid.Empty;
            int currentResult = desktop == null ? -1 : desktop.IsWindowOnCurrentVirtualDesktop(Handle, out current);
            int idResult = desktop == null ? -1 : desktop.GetWindowDesktopId(Handle, out id);
            return new {
                hwnd = Handle.ToInt64(), desktopId = id.ToString(), current = current,
                currentResult = currentResult, idResult = idResult, input = Input.Text,
                clicks = Clicks, shortcut = Shortcuts, down = Down, heldMoves = HeldMoves, up = Up,
                doubles = Doubles, rights = Rights,
                mouseCapture = Canvas.Capture, last = new int[] { Last.X, Last.Y },
                wheel = Wheel, top = List.TopIndex, inputFocused = Input.Focused,
                canvas = Rect(Canvas), button = Rect(Action), inputBox = Rect(Input), list = Rect(List),
                marker = new int[] { color.R, color.G, color.B },
            };
        }
    }

    static void Key(byte key, bool up) { keybd_event(key, 0, up ? 2u : 0u, UIntPtr.Zero); }
    static void Shortcut(params byte[] keys) {
        foreach (byte key in keys) Key(key, false);
        for (int index = keys.Length - 1; index >= 0; index--) Key(keys[index], true);
    }
    static void Activate(Probe probe) {
        // On the dedicated runner, allow ordinary foreground transfer to owned windows.
        Shortcut(0x12, 0x87);
        SetForegroundWindow(probe.Handle);
        probe.Activate();
        probe.ActiveControl = probe.Input;
        AllowSetForegroundWindow(0xffffffff);
    }
    static bool IsDown(int key) { return (GetAsyncKeyState(key) & 0x8000) != 0; }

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
        var lastSerial = 0;
        string currentError = null;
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
                                case "focus-b": Activate(b); break;
                                case "move-a": a.Left += 180; a.Top += 90; break;
                                case "restore-a": a.Location = new Point(58, 66); break;
                                case "steal-on-held-move": a.OnFirstHeldMove = () => Activate(b); break;
                                case "new-desktop": Shortcut(0x5B, 0x11, 0x44); break;
                                case "switch-left": Shortcut(0x5B, 0x11, 0x25); break;
                                case "switch-right": Shortcut(0x5B, 0x11, 0x27); break;
                                case "close-desktop": Shortcut(0x5B, 0x11, 0x73); break;
                                case "show-b":
                                    b = new Probe("Beta", Color.FromArgb(218, 24, 124));
                                    b.Show();
                                    Activate(b);
                                    break;
                                case "quit": Application.ExitThread(); return;
                                default: throw new InvalidOperationException("Unknown command: " + fields[1]);
                            }
                        } catch (Exception ex) { currentError = ex.ToString(); }
                    }
                }
                var snapshot = new {
                    pid = System.Diagnostics.Process.GetCurrentProcess().Id,
                    serial = lastSerial, foreground = GetForegroundWindow().ToInt64(),
                    a = a.Snapshot(desktop), b = b == null ? null : b.Snapshot(desktop),
                    desktopError = desktopError, error = currentError,
                    leftDown = IsDown(0x01), controlDown = IsDown(0x11), shiftDown = IsDown(0x10),
                };
                try { File.WriteAllText(state, json.Serialize(snapshot)); }
                catch (IOException) {}
            };
            a.Shown += (s, e) => { Activate(a); timer.Start(); };
            Application.Run(a);
        }
        if (b != null) b.Dispose();
        if (desktop != null) Marshal.ReleaseComObject(desktop);
    }
}

