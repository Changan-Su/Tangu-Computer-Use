using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Windows.Forms;

static class Program
{
    private const uint NotifyFirst = 0x8042;
    private static readonly JsonSerializerOptions Pretty = new() { WriteIndented = true };
    private static bool Hosted => Environment.GetEnvironmentVariable("GITHUB_ACTIONS") == "true"
        && Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT") == "github-hosted"
        && Environment.GetEnvironmentVariable("GITHUB_WORKFLOW") == "cu-parity-windows"
        && Environment.GetEnvironmentVariable("GITHUB_JOB") == "single-instance-research";

    [STAThread]
    static int Main(string[] arguments)
    {
        if (!Hosted) throw new InvalidOperationException("Use the dedicated GitHub-hosted single instance research job.");
        if (arguments[0] == "worker") return Worker(arguments[1..]);
        return Controller(Path.GetFullPath(arguments[0]));
    }

    private static int Worker(string[] args)
    {
        var mode = args[0];
        var key = args[1];
        var title = args[2];
        var receipt = args[3];
        var parentPid = int.Parse(args[4]);
        bool acquired = false;
        Mutex? mutex = null;
        FileStream? file = null;
        try
        {
            if (mode == "file")
            {
                try
                {
                    file = new FileStream(key, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
                    acquired = true;
                }
                catch (IOException error) when ((error.HResult & 0xffff) == 32)
                {
                    Receipt(receipt, new { outcome = "sharing_violation", error = 32, desktop = Native.Desktop(), session = Process.GetCurrentProcess().SessionId });
                    return 0;
                }
            }
            else
            {
                var prefix = mode == "local" ? @"Local\" : @"Global\";
                mutex = new Mutex(true, prefix + key, out acquired);
            }

            if (!acquired)
            {
                var found = Native.FindWindowW(null, title);
                Native.GetWindowThreadProcessId(found, out var foundPid);
                var addressedOwnFixture = found != IntPtr.Zero && foundPid == parentPid;
                var delivered = addressedOwnFixture && Native.PostMessageW(found, NotifyFirst, IntPtr.Zero, IntPtr.Zero);
                Receipt(receipt, new { outcome = "instance_exists", addressedOwnFixture, delivered, desktop = Native.Desktop(), session = Process.GetCurrentProcess().SessionId });
                return 0;
            }
            using var form = new FixtureForm(receipt) { Text = title, Width = 480, Height = 250 };
            form.Shown += (_, _) => Receipt(receipt, new { outcome = "started", hwnd = form.Handle.ToInt64(), desktop = Native.Desktop(), session = Process.GetCurrentProcess().SessionId });
            Application.Run(form);
            return 0;
        }
        finally
        {
            file?.Dispose();
            if (acquired && mutex is not null) mutex.ReleaseMutex();
            mutex?.Dispose();
        }
    }

    sealed class FixtureForm(string receipt) : Form
    {
        protected override void WndProc(ref Message message)
        {
            if (message.Msg == NotifyFirst) File.AppendAllText(receipt + ".forwarded", "owned window accepted notification\n");
            base.WndProc(ref message);
        }
    }

    private static int Controller(string output)
    {
        Directory.CreateDirectory(output);
        var id = "ForsionP3" + Guid.NewGuid().ToString("N");
        var mainName = Native.Desktop();
        var current = Native.GetThreadDesktop(Native.GetCurrentThreadId());
        var hidden = Native.CreateDesktopW(id, IntPtr.Zero, IntPtr.Zero, 0, 0x0043, IntPtr.Zero);
        if (hidden == IntPtr.Zero) throw new Win32Exception();
        var self = Environment.ProcessPath!;
        var captured = new Dictionary<string, object>
        {
            ["computer"] = Environment.OSVersion.VersionString,
            ["arch"] = RuntimeInformation.ProcessArchitecture.ToString(),
            ["session"] = Process.GetCurrentProcess().SessionId,
            ["visibleDesktop"] = mainName,
            ["hiddenDesktop"] = id
        };
        try
        {
            var desktopAfterCreate = Native.Desktop();
            captured["controllerDesktopAfterCreate"] = desktopAfterCreate;
            if (desktopAfterCreate != mainName && (!Native.SetThreadDesktop(current) || Native.Desktop() != mainName))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "The test controller could not restore its original desktop binding.");
            var trials = new Dictionary<string, object>();
            captured["trials"] = trials;
            foreach (var mode in new[] { "local", "global", "file" })
            {
                var key = mode == "file" ? Path.Combine(output, mode + ".lock") : id + mode;
                var title = "Forsion P3 " + id + " " + mode;
                var firstReceipt = Path.Combine(output, mode + "-visible.json");
                using var first = Native.Start(self, mainName, ["worker", mode, key, title, firstReceipt, "0"]);
                var primary = WaitReceipt(firstReceipt);
                Require(primary.GetProperty("outcome").GetString() == "started", "The normal window did not start.");
                Require(primary.GetProperty("desktop").GetString() == mainName, "The regular window did not attach to the input desktop.");

                var sameReceipt = Path.Combine(output, mode + "-same-control.json");
                using var same = Native.Start(self, mainName, ["worker", mode, key, title, sameReceipt, first.Id.ToString()]);
                var sameDesktop = WaitReceipt(sameReceipt);
                same.Wait();
                if (mode != "file")
                {
                    Require(sameDesktop.GetProperty("delivered").GetBoolean(), "The same desktop positive-control notification did not queue.");
                    Spin(() => File.Exists(firstReceipt + ".forwarded"), "The owned window did not receive the positive-control notification.");
                }

                var hiddenReceipt = Path.Combine(output, mode + "-hidden-shared.json");
                using var blocked = Native.Start(self, id, ["worker", mode, key, title, hiddenReceipt, first.Id.ToString()]);
                var shared = WaitReceipt(hiddenReceipt);
                blocked.Wait();
                Require(shared.GetProperty("desktop").GetString() == id, "The second process did not attach to the hidden desktop object.");
                Require(shared.GetProperty("session").GetInt32() == primary.GetProperty("session").GetInt32(), "The processes did not share a Windows session.");
                var different = mode == "file" ? key + ".independent" : key + "_independent";
                var controlReceipt = Path.Combine(output, mode + "-hidden-independent.json");
                using var independent = Native.Start(self, id, ["worker", mode, different, title + " independent", controlReceipt, first.Id.ToString()]);
                var separate = WaitReceipt(controlReceipt);
                Require(separate.GetProperty("outcome").GetString() == "started" && separate.GetProperty("desktop").GetString() == id,
                    "The independent negative control could not open a hidden window.");
                var hiddenWindows = Native.WindowList(hidden, title);
                Require(hiddenWindows.Count == 1, "The hidden test must enumerate only its independent control window.");
                trials[mode] = new { primary, sameDesktop, hiddenWithSharedResource = shared, hiddenWithIndependentResource = separate, hiddenWindows };
            }
            try { captured["edge"] = Edge(output, id, mainName, hidden, current); }
            catch (Exception edgeError) { captured["edgeError"] = edgeError.Message; }
            captured["pass"] = true;
            return 0;
        }
        catch (Exception error)
        {
            captured["pass"] = false;
            captured["error"] = error.ToString();
            return 1;
        }
        finally
        {
            captured["closedHiddenDesktopHandle"] = Native.CloseDesktop(hidden);
            Receipt(Path.Combine(output, "results.json"), captured);
        }
    }

    private static object Edge(string output, string id, string mainName, IntPtr hidden, IntPtr current)
    {
        var paths = new[] {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe")
        };
        var executable = paths.FirstOrDefault(File.Exists);
        if (executable is null) return new { outcome = "no_edge" };
        var profile = Path.Combine(output, "owned-edge-profile");
        var primary = Path.Combine(output, "primary.html");
        var secondary = Path.Combine(output, "secondary.html");
        var independent = Path.Combine(output, "independent.html");
        var visibleControl = Path.Combine(output, "same-desktop-control.html");
        File.WriteAllText(primary, "<title>Forsion P3 Edge " + id + " primary</title><h1>Primary fixture</h1>");
        File.WriteAllText(secondary, "<title>Forsion P3 Edge " + id + " secondary</title><h1>Secondary fixture</h1>");
        File.WriteAllText(independent, "<title>Forsion P3 Edge " + id + " independent</title><h1>Independent fixture</h1>");
        File.WriteAllText(visibleControl, "<title>Forsion P3 Edge " + id + " same desktop control</title><h1>Same desktop control</h1>");
        static string[] Args(string profile, string html) =>
            ["--user-data-dir=" + profile, "--no-first-run", "--disable-background-networking", "--disable-sync",
                "--disable-extensions", "--disable-features=msEdgeSidebarV2", "--new-window", new Uri(html).AbsoluteUri];
        var titlePrefix = "Forsion P3 Edge " + id;
        try
        {
            using var launch = Native.Start(executable, mainName, Args(profile, primary));
            Spin(() => Native.WindowList(current, titlePrefix).Any(title => title.Contains(" primary")),
                "The isolated Edge profile did not open its primary fixture.");
            using var visibleRepeat = Native.Start(executable, mainName, Args(profile, visibleControl));
            Spin(() => Native.WindowList(current, titlePrefix).Any(title => title.Contains(" same desktop control")),
                "The same-desktop shared Edge profile did not open the control document.");
            var measure = Stopwatch.StartNew();
            using var duplicate = Native.Start(executable, id, Args(profile, secondary));
            Spin(() => duplicate.Exited || Native.WindowList(current, titlePrefix).Any(title => title.Contains(" secondary")) ||
                Native.WindowList(hidden, titlePrefix).Any(title => title.Contains(" secondary")), "The duplicate Edge launch did not report a disposition.");
            using var control = Native.Start(executable, id, Args(profile + "-independent", independent));
            Spin(() => Native.WindowList(hidden, titlePrefix).Any(title => title.Contains(" independent")),
                "An independent Edge profile could not open on the hidden desktop.");
            if (measure.ElapsedMilliseconds < 5000) Thread.Sleep((int)(5000 - measure.ElapsedMilliseconds));
            var visibleTitles = Native.WindowList(current, titlePrefix);
            var hiddenTitles = Native.WindowList(hidden, titlePrefix);
            return new { outcome = visibleTitles.Any(title => title.Contains(" secondary")) ? "forwarded_to_primary_desktop" :
                hiddenTitles.Any(title => title.Contains(" secondary")) ? "started_in_hidden_desktop" : "exited_without_owned_window",
                duplicateExited = duplicate.Exited, duplicateExitCode = duplicate.ExitCode, visibleTitles, hiddenTitles,
                sameDesktopRepeatExitCode = visibleRepeat.ExitCode, observedMs = measure.ElapsedMilliseconds,
                version = FileVersionInfo.GetVersionInfo(executable).ProductVersion };
        }
        finally
        {
            Native.CloseWindows(current, titlePrefix);
            Native.CloseWindows(hidden, titlePrefix);
        }
    }

    private static void Receipt(string file, object value) => File.WriteAllText(file, JsonSerializer.Serialize(value, Pretty));
    private static JsonElement WaitReceipt(string file)
    {
        JsonDocument? result = null;
        Spin(() => {
            if (!File.Exists(file)) return false;
            try { result = JsonDocument.Parse(File.ReadAllText(file)); return true; }
            catch (JsonException) { return false; }
            catch (IOException) { return false; }
        }, "No test fixture receipt: " + Path.GetFileName(file));
        using (result) return result!.RootElement.Clone();
    }
    private static void Spin(Func<bool> ready, string reason)
    {
        for (var i = 0; i < 230; i++)
        {
            if (ready()) return;
            Thread.Sleep(100);
        }
        throw new InvalidOperationException(reason);
    }
    private static void Require(bool ok, string reason)
    {
        if (!ok) throw new InvalidOperationException(reason);
    }
}
