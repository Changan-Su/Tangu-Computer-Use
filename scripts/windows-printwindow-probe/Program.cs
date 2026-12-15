using System.Diagnostics;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static partial class Program
{
    private const int Frames = 12;
    private static readonly Color CoverColor = Color.FromArgb(246, 27, 174);
    private static readonly Color StartColor = Color.FromArgb(253, 114, 4);
    private static readonly Color EndColor = Color.FromArgb(251, 25, 70);
    private static readonly Color ZeroColor = Color.FromArgb(105, 59, 238);
    private static readonly Color OneColor = Color.FromArgb(31, 247, 129);

    [STAThread]
    private static int Main(string[] args)
    {
        if (Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true" ||
            Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT") != "github-hosted" ||
            Environment.GetEnvironmentVariable("CU_PRINTWINDOW_DEDICATED_DESKTOP") != "true")
        {
            Console.Error.WriteLine("Run on a dedicated GitHub-hosted Windows desktop.");
            return 1;
        }

        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        if (args is ["p1-winforms"])
        {
            Application.Run(new P1CounterForm());
            return 0;
        }
        if (args is ["p1", var p1Dir, var p1Electron, var wgc, var p1Output])
            return RunHiddenDesktopProbe(p1Dir, p1Electron, wgc, p1Output);
        if (args is ["p1-webview", var p1Html, var p1Profile, var p1Option])
        {
            StartWebView(p1Html, p1Profile, p1Option == "default" ? null : p1Option, WebViewStartupLog(p1Profile));
            return 0;
        }
        if (args is ["webview", var html, var profile])
        {
            StartWebView(html, profile);
            return 0;
        }

        if (args is not [var fixtureDir, var electron, var output])
        {
            Console.Error.WriteLine("Usage: PrintWindowProbe <fixtureDir> <electron.exe> <output>");
            return 1;
        }

        string page = Path.GetFullPath(Path.Combine(fixtureDir, "counter.html"));
        string outputDir = Path.GetFullPath(output);
        Directory.CreateDirectory(outputDir);
        string scratch = Directory.CreateTempSubdirectory("tangu-printwindow-").FullName;
        var results = new List<Trial>();
        var failures = new List<Failure>();
        var versions = new Dictionary<string, string>();
        var applications = new[] { "Chrome", "Electron", "WebView2" };
        string? selectedApplication = Environment.GetEnvironmentVariable("CU_PRINTWINDOW_FIXTURE");
        if (selectedApplication is not null && selectedApplication != "all")
        {
            if (!applications.Contains(selectedApplication)) throw new ArgumentException("Unknown fixture selection.");
            applications = new[] { selectedApplication };
        }
        string? chrome = new[] { Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86) }
            .Select(folder => Path.Combine(folder, "Google", "Chrome", "Application", "chrome.exe"))
            .FirstOrDefault(File.Exists);
        foreach (var app in applications)
        foreach (var (round, flag) in new[] { (1, 0u), (1, 2u), (2, 2u), (2, 0u) })
        {
            Process? child = null;
            try
            {
                string profileDir = Path.Combine(scratch, $"{app}-{round}-{flag}");
                Directory.CreateDirectory(profileDir);
                (child, var title, var version) = app switch
                {
                    "Chrome" => StartChrome(chrome, page, profileDir),
                    "Electron" => StartElectron(electron, fixtureDir, page, profileDir),
                    _ => StartWebViewProcess(page, profileDir),
                };
                versions[app] = version;
                IntPtr window = WaitForWindow(child, title);
                VerifyExposedCounter(window);
                using var cover = new Form
                {
                    FormBorderStyle = FormBorderStyle.None,
                    StartPosition = FormStartPosition.Manual,
                    TopMost = true,
                    ShowInTaskbar = false,
                    BackColor = CoverColor,
                    Text = "Tangu A0 opaque cover",
                };

                results.Add(Measure(app, round, window, cover, covered: false, flag, outputDir));
                Cover(window, cover);
                results.Add(Measure(app, round, window, cover, covered: true, flag, outputDir));
            }
            catch (Exception error)
            {
                failures.Add(new(app, round, flag, error.ToString()));
                Console.Error.WriteLine($"{app} round {round} flag {flag}: {error.Message}");
            }
            finally
            {
                if (child is not null)
                {
                    try
                    {
                        if (!child.HasExited)
                        {
                            child.Kill(entireProcessTree: true);
                            child.WaitForExit(5000);
                        }
                    }
                    finally { child.Dispose(); }
                }
            }
        }
        var report = new
        {
            Os = RuntimeInformation.OSDescription,
            OsArchitecture = RuntimeInformation.OSArchitecture.ToString(),
            Runner = Environment.GetEnvironmentVariable("ImageOS"),
            RunnerImage = Environment.GetEnvironmentVariable("ImageVersion"),
            Desktop = Screen.PrimaryScreen?.Bounds.ToString(),
            Versions = versions,
            Results = results,
            FixtureFailures = failures
        };
        File.WriteAllText(Path.Combine(outputDir, "results.json"),
            JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }));
        return failures.Count == 0 ? 0 : 1;
    }

    private static (Process, string, string) StartChrome(string? chrome, string page, string profile)
    {
        if (chrome is null) throw new FileNotFoundException("Chrome is not installed on the runner.");
        var process = Start(chrome, "--no-first-run", "--no-default-browser-check", "--disable-sync",
            $"--user-data-dir={profile}", "--window-size=720,520", "--window-position=40,60",
            $"--app={new Uri(page).AbsoluteUri}");
        return (process, "Tangu A0 counter", FileVersionInfo.GetVersionInfo(chrome).ProductVersion ?? "unknown");
    }

    private static (Process, string, string) StartElectron(string electron, string fixtureDir, string page, string profile)
    {
        string executable = Path.GetFullPath(electron);
        return (Start(executable, Path.GetFullPath(Path.Combine(fixtureDir, "electron-fixture.cjs")), page, profile),
            "Tangu A0 Electron", FileVersionInfo.GetVersionInfo(executable).ProductVersion ?? "unknown");
    }

    private static Process Start(string executable, params string[] args)
    {
        var info = new ProcessStartInfo(executable) { UseShellExecute = false };
        foreach (string arg in args) info.ArgumentList.Add(arg);
        return Process.Start(info) ?? throw new InvalidOperationException($"Cannot launch {executable}.");
    }

    private static (Process, string, string) StartWebViewProcess(string html, string profile)
    {
        string version = CoreWebView2Environment.GetAvailableBrowserVersionString();
        return (Start(Environment.ProcessPath!, "webview", html, profile), "Tangu A0 WebView2", version);
    }

    private static string WebViewStartupLog(string profile) => profile + ".startup.log";

    private static void StartWebView(string html, string profile, string? additionalArguments = null, string? startupLog = null)
    {
        var startup = Stopwatch.StartNew();
        void Mark(string stage)
        {
            if (startupLog is not null) File.AppendAllLines(startupLog, [$"{startup.ElapsedMilliseconds}ms {stage}"]);
        }

        Mark("fixture started");
        using var window = new Form
        {
            Text = "Tangu A0 loading WebView2", StartPosition = FormStartPosition.Manual,
            Bounds = new Rectangle(40, 60, 720, 520),
        };
        using var webview = new WebView2 { Dock = DockStyle.Fill };
        window.Controls.Add(webview);
        window.Shown += async (_, _) =>
        {
            try
            {
                Mark("form shown");
                var options = additionalArguments is null ? null : new CoreWebView2EnvironmentOptions(additionalArguments);
                var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: profile, options: options);
                Mark($"environment created ({environment.BrowserVersionString})");
                await webview.EnsureCoreWebView2Async(environment);
                Mark("controller initialized");
                webview.NavigationStarting += (_, _) => Mark("navigation started");
                webview.NavigationCompleted += (_, navigation) =>
                {
                    if (navigation.IsSuccess)
                    {
                        Mark("navigation succeeded");
                        window.Text = "Tangu A0 WebView2";
                    }
                    else
                    {
                        Mark($"navigation failed ({navigation.WebErrorStatus})");
                        Console.Error.WriteLine($"WebView2 navigation failed: {navigation.WebErrorStatus}");
                        window.Close();
                    }
                };
                Mark("assigning local fixture page");
                webview.Source = new Uri(html);
            }
            catch (Exception error)
            {
                Mark($"initialization failed ({error.GetType().Name}, 0x{error.HResult:X8})");
                Console.Error.WriteLine(error);
                window.Close();
            }
        };
        Mark("entering form message loop");
        Application.Run(window);
    }

    private static IntPtr WaitForWindow(Process child, string title)
    {
        var timeout = Stopwatch.StartNew();
        while (timeout.Elapsed.TotalSeconds < 30 && !child.HasExited)
        {
            var window = Native.WindowForProcess((uint)child.Id, title);
            if (window != IntPtr.Zero)
            {
                Pump(1800);
                return window;
            }
            Pump(100);
        }
        throw new InvalidOperationException($"No visible '{title}' window for owned PID {child.Id}.");
    }

    private static void VerifyExposedCounter(IntPtr window)
    {
        Native.RaiseInZOrder(window);
        Native.SetForegroundWindow(window);
        var bounds = Native.Bounds(window);
        var center = new Point(bounds.Left + bounds.Width / 2, bounds.Top + bounds.Height / 2);
        var ticks = new HashSet<int>();
        int samplesWithWindowExposed = 0;
        var timeout = Stopwatch.StartNew();
        while (timeout.Elapsed.TotalSeconds < 20)
        {
            Pump(220);
            if (Native.GetAncestor(Native.WindowFromPoint(center), 2) != window) continue;
            samplesWithWindowExposed++;
            using var bitmap = ScreenPixels(bounds);
            int? counter = ReadCounter(bitmap);
            if (counter is int tick && Age(tick, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) <= 1000 &&
                ticks.Add(tick) && ticks.Count == 3) return;
        }
        throw new InvalidOperationException($"The exposed screen produced {ticks.Count} fresh counter values " +
            $"across {samplesWithWindowExposed} screen samples that showed the target HWND.");
    }

    private static void Cover(IntPtr window, Form cover)
    {
        cover.Bounds = Native.Bounds(window);
        cover.Show();
        cover.Activate();
        Pump(1500);
        VerifyCover(window, cover);
    }

    private static void VerifyCover(IntPtr window, Form cover)
    {
        Rectangle bounds = Native.Bounds(window);
        if (!cover.Bounds.Contains(bounds))
            throw new InvalidOperationException("The opaque cover does not contain the target bounds.");
        using var screenshot = ScreenPixels(bounds);
        foreach (int x in new[] { 8, bounds.Width / 2, bounds.Width - 9 })
        {
            foreach (int y in new[] { 8, bounds.Height / 2, bounds.Height - 9 })
            {
                var screen = new Point(bounds.Left + x, bounds.Top + y);
                if (Native.GetAncestor(Native.WindowFromPoint(screen), 2) != cover.Handle ||
                    !Similar(screenshot.GetPixel(x, y), CoverColor))
                    throw new InvalidOperationException("The screen control showed something other than the opaque cover.");
            }
        }
    }

    private static Bitmap ScreenPixels(Rectangle bounds)
    {
        var bitmap = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppRgb);
        try
        {
            using var graphics = Graphics.FromImage(bitmap);
            graphics.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
            return bitmap;
        }
        catch
        {
            bitmap.Dispose();
            throw;
        }
    }

    private static Trial Measure(string app, int round, IntPtr window, Form cover, bool covered, uint flag, string output)
    {
        var samples = new List<Sample>();
        var rect = Native.Bounds(window);
        for (int index = 0; index < Frames; index++)
        {
            if (covered && (index == 0 || index == Frames - 1)) VerifyCover(window, cover);
            using var bitmap = Native.Capture(window, rect.Size, flag, out bool printed, out double elapsed);
            long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            int? counter = printed ? ReadCounter(bitmap) : null;
            int? age = counter is int tick ? Age(tick, now) : null;
            samples.Add(new(printed, counter, age, elapsed));
            if (index == 0 || index == Frames - 1)
            {
                string phase = covered ? "covered" : "exposed";
                bitmap.Save(Path.Combine(output, $"{app}-{round}-{phase}-{flag}-{index}.png"), ImageFormat.Png);
            }
            Pump(240);
        }

        var fresh = samples.Where(sample => sample.AgeMs is >= 0 and <= 1000).ToArray();
        bool updates = fresh.Select(sample => sample.Counter).Distinct().Count() >= 3 &&
            samples[0].AgeMs is >= 0 and <= 1000 && samples[^1].AgeMs is >= 0 and <= 1000;
        Console.WriteLine($"{app} round {round} {(covered ? "covered" : "exposed")} flag {flag}: " +
            $"{fresh.Length}/{samples.Count} fresh, median {Median(samples.Select(sample => sample.CallMs)):F2} ms");
        return new(app, round, covered, flag, updates, fresh.Length,
            Median(samples.Select(sample => sample.CallMs)), samples.Max(sample => sample.CallMs), samples);
    }

    private static int Age(int tick, long timestamp)
    {
        return (int)(((timestamp / 100 - tick) & 65535) * 100 + timestamp % 100);
    }

    private static double Median(IEnumerable<double> values)
    {
        var ordered = values.Order().ToArray();
        return (ordered[(ordered.Length - 1) / 2] + ordered[ordered.Length / 2]) / 2;
    }

    private static int? ReadCounter(Bitmap bitmap)
    {
        var bits = bitmap.LockBits(new Rectangle(Point.Empty, bitmap.Size), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try
        {
            var pixels = new byte[Math.Abs(bits.Stride) * bitmap.Height];
            Marshal.Copy(bits.Scan0, pixels, 0, pixels.Length);
            bool IsColor(int x, int y, Color expected)
            {
                int offset = y * bits.Stride + x * 4;
                return Math.Abs(pixels[offset] - expected.B) < 8 &&
                    Math.Abs(pixels[offset + 1] - expected.G) < 8 &&
                    Math.Abs(pixels[offset + 2] - expected.R) < 8;
            }

            for (int y = 8; y < bitmap.Height - 8; y += 3)
            {
                for (int x = 0; x < bitmap.Width - 100; x++)
                {
                    if (!IsColor(x, y, StartColor)) continue;
                    int end = x + 1;
                    while (end < bitmap.Width && IsColor(end, y, StartColor)) end++;
                    double scale = (end - x) / 24.0;
                    int stop = x + (int)Math.Round(356 * scale);
                    if (scale is >= 0.75 and <= 2.5 && stop < bitmap.Width && IsColor(stop, y, EndColor))
                    {
                        int number = 0;
                        bool complete = true;
                        for (int bit = 0; bit < 16; bit++)
                        {
                            int center = x + (int)Math.Round((34 + bit * 20) * scale);
                            if (IsColor(center, y, OneColor)) number |= 1 << bit;
                            else if (!IsColor(center, y, ZeroColor)) complete = false;
                        }
                        if (complete) return number;
                    }
                    x = end - 1;
                }
            }
            return null;
        }
        finally { bitmap.UnlockBits(bits); }
    }

    private static bool Similar(Color actual, Color expected) =>
        Math.Abs(actual.R - expected.R) < 8 && Math.Abs(actual.G - expected.G) < 8 && Math.Abs(actual.B - expected.B) < 8;

    private static void Pump(int ms)
    {
        var timer = Stopwatch.StartNew();
        do
        {
            Application.DoEvents();
            Thread.Sleep(15);
        } while (timer.ElapsedMilliseconds < ms);
    }

    private sealed record Sample(bool PrintWindowSucceeded, int? Counter, int? AgeMs, double CallMs);
    private sealed record Trial(string App, int Round, bool Covered, uint Flag, bool Updates, int FreshFrames,
        double MedianCallMs, double MaxCallMs, IReadOnlyList<Sample> Samples);
    private sealed record Failure(string App, int Round, uint Flag, string Error);

    private static class Native
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct Rect { public int Left, Top, Right, Bottom; }
        private delegate bool EnumProc(IntPtr hwnd, IntPtr data);

        [DllImport("user32")] private static extern bool EnumWindows(EnumProc callback, IntPtr data);
        [DllImport("user32")] private static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder name, int size);
        [DllImport("user32")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32")] private static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
        [DllImport("user32")] internal static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
        [DllImport("user32")] internal static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
        [DllImport("user32")] internal static extern IntPtr WindowFromPoint(Point position);
        [DllImport("user32")] private static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32")] private static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
        [DllImport("user32")] private static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
        [DllImport("gdi32")] private static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32")] private static extern IntPtr CreateCompatibleBitmap(IntPtr dc, int width, int height);
        [DllImport("gdi32")] private static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
        [DllImport("gdi32")] private static extern bool PatBlt(IntPtr dc, int x, int y, int width, int height, uint rop);
        [DllImport("gdi32")] private static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32")] private static extern bool DeleteObject(IntPtr obj);

        internal static IntPtr WindowForProcess(uint pid, string title)
        {
            var result = IntPtr.Zero;
            EnumWindows((hwnd, _) =>
            {
                GetWindowThreadProcessId(hwnd, out uint owner);
                if (owner != pid || !IsWindowVisible(hwnd)) return true;
                var name = new StringBuilder(250);
                GetWindowText(hwnd, name, name.Capacity);
                if (!name.ToString().Contains(title, StringComparison.Ordinal)) return true;
                result = hwnd;
                return false;
            }, IntPtr.Zero);
            return result;
        }

        internal static Rectangle Bounds(IntPtr hwnd)
        {
            if (!GetWindowRect(hwnd, out Rect rect))
                throw new InvalidOperationException("Cannot read target rectangle.");
            return Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom);
        }

        internal static void RaiseInZOrder(IntPtr hwnd)
        {
            const uint showWithoutMovingOrResizing = 0x0043;
            SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, showWithoutMovingOrResizing);
        }

        internal static Bitmap Capture(IntPtr hwnd, Size size, uint flag, out bool printed, out double ms)
        {
            var source = GetDC(hwnd);
            if (source == IntPtr.Zero) throw new InvalidOperationException("GetDC failed.");
            IntPtr memory = IntPtr.Zero, bitmap = IntPtr.Zero;
            try
            {
                memory = CreateCompatibleDC(source);
                bitmap = CreateCompatibleBitmap(source, size.Width, size.Height);
                if (memory == IntPtr.Zero || bitmap == IntPtr.Zero)
                    throw new InvalidOperationException("Cannot allocate GDI target.");
                var previous = SelectObject(memory, bitmap);
                if (previous == IntPtr.Zero || previous == new IntPtr(-1))
                    throw new InvalidOperationException("Cannot select GDI bitmap.");
                try
                {
                    PatBlt(memory, 0, 0, size.Width, size.Height, 0x00000042); // BLACKNESS
                    var start = Stopwatch.GetTimestamp();
                    printed = PrintWindow(hwnd, memory, flag);
                    ms = Stopwatch.GetElapsedTime(start).TotalMilliseconds;
                }
                finally { SelectObject(memory, previous); }

                return Image.FromHbitmap(bitmap);
            }
            finally
            {
                if (bitmap != IntPtr.Zero) DeleteObject(bitmap);
                if (memory != IntPtr.Zero) DeleteDC(memory);
                ReleaseDC(hwnd, source);
            }
        }
    }
}
