using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

[assembly: AssemblyTitle("Cu Localized Launcher Fixture")]

sealed class WindowsLaunchInputFixture : Form {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint threadId);
    [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
    [DllImport("imm32.dll")] static extern IntPtr ImmGetContext(IntPtr hwnd);
    [DllImport("imm32.dll")] static extern bool ImmReleaseContext(IntPtr hwnd, IntPtr context);
    [DllImport("imm32.dll")] static extern bool ImmIsIME(IntPtr layout);
    [DllImport("imm32.dll")] static extern bool ImmGetOpenStatus(IntPtr context);
    [DllImport("imm32.dll", CharSet = CharSet.Unicode)] static extern uint ImmGetDescription(
        IntPtr layout, StringBuilder description, uint capacity);

    readonly TextBox input = new TextBox();
    readonly Timer sample = new Timer();
    readonly string statePath;
    readonly IntPtr originalForeground = GetForegroundWindow();
    readonly int pid = Process.GetCurrentProcess().Id;
    int changes;

    WindowsLaunchInputFixture(string executable) {
        statePath = Path.ChangeExtension(executable, ".json");
        Text = Path.GetFileNameWithoutExtension(executable);
        StartPosition = FormStartPosition.Manual;
        Location = new Point(36, 96);
        AutoScaleMode = AutoScaleMode.None;
        ClientSize = new Size(342, 188);
        FormBorderStyle = FormBorderStyle.FixedToolWindow;
        ShowInTaskbar = false;
        BackColor = Color.FromArgb(36, 117, 193);
        input.AccessibleName = "Launch fixture editor";
        input.SetBounds(24, 24, 261, 27);
        input.Text = "fixture initial";
        input.TextChanged += (sender, args) => changes++;
        Controls.Add(input);
        sample.Interval = 100;
        sample.Tick += (sender, args) => Publish();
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
        Publish();
        sample.Start();
    }

    void Publish() {
        var layout = GetKeyboardLayout(0); // Timer runs on the fixture HWND's thread.
        var description = new StringBuilder(256);
        ImmGetDescription(layout, description, (uint)description.Capacity);
        var context = ImmGetContext(input.Handle);
        string open = "null";
        if (context != IntPtr.Zero) {
            open = ImmGetOpenStatus(context) ? "true" : "false";
            ImmReleaseContext(input.Handle, context);
        }
        var encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes(input.Text));
        var description64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(description.ToString()));
        var line = String.Format("{{\"pid\":{0},\"hwnd\":{1},\"value64\":\"{2}\",\"edits\":{3},\"hkl\":\"{4:X}\",\"isIme\":{5},\"imeOpen\":{6},\"clipboardSequence\":{7},\"foregroundPreserved\":{8},\"imeDescription64\":\"{9}\"}}",
            pid, Handle.ToInt64(), encoded, changes, layout.ToInt64(),
            ImmIsIME(layout) ? "true" : "false", open, GetClipboardSequenceNumber(),
            GetForegroundWindow() == originalForeground ? "true" : "false", description64);
        File.WriteAllText(statePath, line);
    }

    [STAThread]
    static void Main() {
        SetProcessDPIAware();
        Application.Run(new WindowsLaunchInputFixture(Assembly.GetExecutingAssembly().Location));
    }
}
