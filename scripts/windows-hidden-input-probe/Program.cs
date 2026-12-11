using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows.Automation;
using System.Windows.Forms;

record FixtureState(int Pid, string Desktop, long Window, long Edit, long Button,
    string Text, int SelectionLength, int Clicks, int Enter, int A, int CtrlA, bool Focused);

static class Probe
{
    static string Root = "";
    const string Contents = "abc中文";
    static readonly JsonSerializerOptions Json = new() { WriteIndented = true };

    [STAThread]
    static int Main(string[] args)
    {
        if (Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true" ||
            Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT") != "github-hosted" ||
            Environment.GetEnvironmentVariable("GITHUB_JOB") != "hidden-input-research")
            return 2;

        Root = Path.GetFullPath(args[0]);
        Directory.CreateDirectory(Root);
        if (args.Length == 3 && args[1] == "fixture") { Fixture(args[2]); return 0; }
        if (args.Length == 5 && args[1] == "probe")
        {
            var role = args[4];
            try { Save(args[2], Invoke(args[3], Read(role), role)); }
            catch (Exception error) { Save(args[2], new { exception = error.GetType().Name, error.HResult, error.Message }); }
            return 0;
        }

        var report = new Dictionary<string, object>();
        var actions = new List<object>();
        report["actions"] = actions;
        report["build"] = Environment.OSVersion.Version.ToString();
        report["edition"] = Microsoft.Win32.Registry.GetValue(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion", "EditionID", null) ?? "";
        report["architecture"] = RuntimeInformation.OSArchitecture.ToString();
        var exit = 1;
        var desktop = IntPtr.Zero;
        try
        {
            var original = InputNative.ActiveDesktop();
            report["inputDesktopBefore"] = original;
            if (Native.Desktop() != original) throw new InvalidOperationException("The initial controller does not belong to the input desktop.");
            var hidden = "ForsionInput-" + Guid.NewGuid().ToString("N")[..10];
            desktop = Native.CreateDesktopW(hidden, IntPtr.Zero, IntPtr.Zero, 0, 0x01ff, IntPtr.Zero);
            if (desktop == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
            var exe = Environment.ProcessPath ?? throw new InvalidOperationException("Fixture executable unavailable.");
            using var activeApp = Native.Start(exe, original, [Root, "fixture", "active"]);
            using var hiddenApp = Native.Start(exe, hidden, [Root, "fixture", "hidden"]);
            var active = WaitState("active");
            var other = WaitState("hidden");
            if (active.Desktop != original || other.Desktop != hidden || active.Pid != activeApp.Id || other.Pid != hiddenApp.Id)
                throw new InvalidOperationException("The child processes are not on their requested desktops.");
            report["activeFixture"] = active;
            report["hiddenFixture"] = other;

            void Run(string source, string sourceDesktop, string target, string mode)
            {
                if (InputNative.ActiveDesktop() != original) throw new InvalidOperationException("Unexpected input desktop before probe action.");
                var before = Read(target);
                var otherRole = target == "active" ? "hidden" : "active";
                var otherBefore = Read(otherRole);
                var key = $"{source}-{target}-{mode}";
                using var actor = Native.Start(exe, sourceDesktop, [Root, "probe", "actor-" + key, mode, target]);
                var actorPath = Path.Combine(Root, "actor-" + key + ".json");
                object outcome;
                try
                {
                    actor.Wait();
                    using var json = JsonDocument.Parse(File.ReadAllText(actorPath));
                    outcome = json.RootElement.Clone();
                }
                catch (TimeoutException error)
                {
                    outcome = new { timedOut = true, error.Message };
                    actor.Dispose();
                }
                Thread.Sleep(550);
                var after = Read(target);
                var otherAfter = Read(otherRole);
                actions.Add(new { source, sourceDesktop, target, mode, actor = outcome, before, after, otherBefore, otherAfter,
                    inputDesktop = InputNative.ActiveDesktop() });
                if (InputNative.ActiveDesktop() != original) throw new InvalidOperationException("An input action changed the input desktop.");
            }

            foreach (var mode in new[] { "click", "characters", "ctrl-a", "enter" })
            {
                Run("active", original, "active", mode);
                Run("hidden", hidden, "hidden", mode);
                Run("active", original, "hidden", mode);
            }
            foreach (var mode in new[] { "uia-invoke", "uia-value" })
            {
                Run("active", original, "active", mode);
                Run("hidden", hidden, "hidden", mode);
                Run("active", original, "hidden", mode);
                Run("hidden", hidden, "active", mode);
            }

            File.WriteAllText(Path.Combine(Root, "focus-active"), "");
            Thread.Sleep(400);
            var beforePositive = Read("active").Text;
            Run("active", original, "active", "send-input");
            if (!beforePositive.Contains('Q') && Read("active").Text.Contains('Q'))
                Run("hidden", hidden, "active", "send-input");
            else
                report["hiddenSendInputSkipped"] = "The owned active editor did not receive the positive-control marker.";
            report["inputDesktopAfter"] = InputNative.ActiveDesktop();
            exit = 0;
        }
        catch (Exception error) { report["failure"] = error.ToString(); }
        finally
        {
            if (desktop != IntPtr.Zero) report["closedHiddenDesktop"] = Native.CloseDesktop(desktop);
            Save("results", report);
        }

        return exit;
    }

    static void Fixture(string role)
    {
        using var form = new Form { Text = "Forsion P2 synthetic input " + role, Width = 445, Height = 235 };
        var edit = new TextBox { Name = "P2Editor", AccessibleName = "P2 editor", Left = 20, Top = 16, Width = 380, Height = 85, Multiline = true };
        var button = new Button { Name = "P2Button", AccessibleName = "P2 button", Text = "P2 button", Left = 20, Top = 120, Width = 110 };
        form.Controls.Add(edit);
        form.Controls.Add(button);
        var clicks = 0;
        var enter = 0;
        var a = 0;
        var ctrlA = 0;
        button.Click += (_, _) => clicks++;
        edit.KeyDown += (_, evt) =>
        {
            if (evt.KeyCode == Keys.Enter) enter++;
            if (evt.KeyCode == Keys.A) a++;
            if (evt.KeyCode == Keys.A && evt.Control) ctrlA++;
        };
        void Snapshot()
        {
            Save(role, new FixtureState(Environment.ProcessId, Native.Desktop(), form.Handle.ToInt64(),
                edit.Handle.ToInt64(), button.Handle.ToInt64(), edit.Text, edit.SelectionLength,
                clicks, enter, a, ctrlA, edit.Focused));
        }

        using var timer = new System.Windows.Forms.Timer { Interval = 100 };
        timer.Tick += (_, _) =>
        {
            if (role == "active" && File.Exists(Path.Combine(Root, "focus-active")))
            {
                File.Delete(Path.Combine(Root, "focus-active"));
                InputNative.SetForegroundWindow(form.Handle);
                edit.Focus();
            }
            Snapshot();
        };
        form.Shown += (_, _) => { edit.Focus(); Snapshot(); timer.Start(); };
        System.Windows.Forms.Application.Run(form);
    }

    static object Invoke(string mode, FixtureState target, string role)
    {
        var window = new IntPtr(target.Window);
        var edit = new IntPtr(target.Edit);
        var button = new IntPtr(target.Button);
        if (mode == "send-input")
            return role == "active" ? InputNative.TypeOnlyIntoVisible(target, Native.Desktop() == target.Desktop ? 'Q' : 'Z') :
                throw new InvalidOperationException("SendInput positive control requires the active fixture.");

        if (mode is "uia-invoke" or "uia-value")
        {
            var element = AutomationElement.FromHandle(mode == "uia-invoke" ? button : edit);
            if (element is null) return new { completed = false, sourceDesktop = Native.Desktop(), reason = "UIA could not resolve the known fixture handle." };
            if (element.Current.ProcessId != target.Pid)
                return new { completed = false, sourceDesktop = Native.Desktop(), reason = "UIA element ownership did not match the fixture." };
            if (mode == "uia-invoke")
                ((InvokePattern)element.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
            else
                ((ValuePattern)element.GetCurrentPattern(ValuePattern.Pattern)).SetValue("P2 UIA value from " + Native.Desktop());
            return new { completed = true, sourceDesktop = Native.Desktop(), target = target.Desktop };
        }

        InputNative.RequireOwner(window, target.Pid);
        InputNative.RequireOwner(edit, target.Pid);
        InputNative.RequireOwner(button, target.Pid);

        var result = new List<object>();
        void Post(IntPtr hwnd, uint message, int key, int flags = 1)
        {
            var success = InputNative.Post(hwnd, message, new IntPtr(key), new IntPtr(flags));
            result.Add(new { message, key, success, error = success ? 0 : Marshal.GetLastWin32Error() });
        }
        void Key(IntPtr hwnd, int value, int scan, bool down)
            => Post(hwnd, down ? 0x0100u : 0x0101u, value, 1 | (scan << 16) | (down ? 0 : unchecked((int)0xc0000000)));

        switch (mode)
        {
            case "click":
                Post(button, 0x0201, 1, 15 | (12 << 16));
                Post(button, 0x0202, 0, 15 | (12 << 16));
                break;
            case "characters":
                foreach (var ch in Contents) Post(edit, 0x0102, ch);
                break;
            case "ctrl-a":
                Key(edit, 0x11, 0x1d, true);
                Key(edit, 0x41, 0x1e, true);
                Key(edit, 0x41, 0x1e, false);
                Key(edit, 0x11, 0x1d, false);
                break;
            case "enter":
                Key(edit, 0x0d, 0x1c, true);
                Key(edit, 0x0d, 0x1c, false);
                break;
            default: throw new ArgumentException("Unknown fixture input mode.", nameof(mode));
        }
        return result;
    }

    static FixtureState Read(string role)
    {
        var file = Path.Combine(Root, role + ".json");
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                using var stream = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                return JsonSerializer.Deserialize<FixtureState>(stream) ?? throw new InvalidOperationException("Missing fixture state.");
            }
            catch (IOException) when (attempt < 10) { Thread.Sleep(20); }
        }
    }

    static FixtureState WaitState(string role)
    {
        for (var attempt = 0; attempt < 75; attempt++)
        {
            if (File.Exists(Path.Combine(Root, role + ".json"))) return Read(role);
            Thread.Sleep(100);
        }
        throw new TimeoutException("The owned " + role + " fixture did not display a window.");
    }

    static void Save(string name, object value)
    {
        var path = Path.Combine(Root, name + ".json");
        var tmp = path + ".next";
        File.WriteAllText(tmp, JsonSerializer.Serialize(value, Json));
        for (var attempt = 0; ; attempt++)
        {
            try { File.Move(tmp, path, true); break; }
            catch (IOException) when (attempt < 3) { Thread.Sleep(25); }
        }
    }
}

