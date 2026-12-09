using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public sealed class WindowsJevFixture : Form {
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    readonly string stateFile;
    readonly IntPtr originalForeground;
    readonly FixtureList list = new FixtureList();
    int scrolls;

    sealed class FixtureList : ListBox {
        public Action OnNativeScroll;
        protected override void WndProc(ref Message message) {
            base.WndProc(ref message);
            if (message.Msg == 0x0197 && OnNativeScroll != null) {
                OnNativeScroll();
                // Apply the scroll but outlast the helper's dispatch timeout.
                // Only an independent top-index read can confirm the effect.
                Thread.Sleep(510);
            }
        }
    }

    WindowsJevFixture(string stateFile, string title) {
        this.stateFile = stateFile;
        originalForeground = GetForegroundWindow();
        Text = title;
        FormBorderStyle = FormBorderStyle.FixedToolWindow;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Location = new Point(28, 72);
        ClientSize = new Size(248, 128);
        BackColor = Color.FromArgb(29, 169, 239);
        list.SetBounds(24, 22, 155, 81);
        list.AccessibleName = "Jev fixture list";
        for (int i = 1; i <= 24; i++) list.Items.Add("Fixture row " + i);
        Controls.Add(list);
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    protected override CreateParams CreateParams {
        get {
            var parameters = base.CreateParams;
            parameters.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE.
            return parameters;
        }
    }

    protected override void OnShown(EventArgs args) {
        base.OnShown(args);
        list.OnNativeScroll = () => {
            scrolls++;
            if (list.TopIndex > 0) BackColor = Color.FromArgb(54, 198, 94);
            Update();
            Publish();
        };
        Publish();
    }

    void Publish() {
        Rect root, control;
        if (!GetWindowRect(Handle, out root) || !GetWindowRect(list.Handle, out control)) {
            throw new InvalidOperationException("Missing native fixture bounds");
        }
        var state = String.Format("{{\"width\":{0},\"height\":{1},\"x\":{2},\"y\":{3},\"scrolls\":{4},\"top\":{5},\"foregroundPreserved\":{6}}}",
            root.Right - root.Left, root.Bottom - root.Top,
            (control.Left + control.Right) / 2 - root.Left, (control.Top + control.Bottom) / 2 - root.Top,
            scrolls, list.TopIndex, GetForegroundWindow() == originalForeground ? "true" : "false");
        File.WriteAllText(stateFile, state);
    }

    public static void Run(string stateFile, string title) {
        SetProcessDPIAware();
        Application.Run(new WindowsJevFixture(stateFile, title));
    }
}
