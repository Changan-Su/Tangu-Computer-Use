using System.ComponentModel;
using System.Diagnostics;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

internal static partial class Program
{
    private const string P1WinFormsTitle = "Tangu P1 managed counter";
    private const string P1ElectronTitle = "Tangu P1 Electron counter";
    private sealed record P1Sample(int? Counter, int? AgeMs, double CallMs, string Output);
    private sealed record P1Trial(string Desktop, string App, string Switch, string Method, bool Updates,
        int Fresh, double MedianCallMs, IReadOnlyList<P1Sample> Samples);
    private sealed record WebViewStartup(string Desktop, string Switch, IReadOnlyList<string> Stages);

    private static int RunHiddenDesktopProbe(string fixtureDir, string electron, string wgc, string output)
    {
        string desktop = "TanguP1-" + Guid.NewGuid().ToString("N")[..12];
        string initial = P1Native.InputDesktopName();
        string resultDir = Path.GetFullPath(output);
        Directory.CreateDirectory(resultDir);
        var trials = new List<P1Trial>();
        var failures = new List<string>();
        var webViewStartup = new List<WebViewStartup>();
        var scratch = Directory.CreateTempSubdirectory("tangu-p1-");
        IntPtr hidden = IntPtr.Zero;
        try
        {
            RunDesktop(initial, hidden: false);
            Exception? failure = null;
            var thread = new Thread(() =>
            {
                try
                {
                    hidden = P1Native.CreateDesktop(desktop);
                    P1Native.AttachThread(hidden, desktop);
                    RunDesktop(desktop, hidden: true);
                }
                catch (Exception error) { failure = error; }
            });
            thread.Start();
            thread.Join();
            if (failure is not null) throw failure;
        }
        catch (Exception error)
        {
            failures.Add(error.ToString());
            Console.Error.WriteLine(error);
        }
        finally
        {
            if (hidden != IntPtr.Zero && !P1Native.CloseDesktop(hidden))
                failures.Add("The inactive desktop handle did not close.");
        }

        string final = P1Native.InputDesktopName();
        if (initial != final || initial == desktop) failures.Add("The original input desktop was not retained.");
        bool ownedControl = trials.Any(t => t.Desktop == initial && t.App == "WinForms" && t.Method == "PrintWindow(0)" && t.Updates);
        if (!ownedControl) failures.Add("The input-desktop WinForms print control did not update.");
        File.WriteAllText(Path.Combine(resultDir, "p1-results.json"), JsonSerializer.Serialize(new
        {
            Version = Environment.OSVersion.Version.ToString(),
            Architecture = RuntimeInformation.OSArchitecture.ToString(),
            InputBefore = initial,
            InputAfter = final,
            Hidden = desktop,
            Trials = trials,
            Failures = failures,
            WebViewStartup = webViewStartup,
        }, new JsonSerializerOptions { WriteIndented = true }));
        return failures.Count == 0 ? 0 : 1;

        void RunDesktop(string name, bool hidden)
        {
            if (P1Native.ThreadDesktopName() != name || P1Native.InputDesktopName() != initial)
                throw new InvalidOperationException("Probe thread or input desktop does not match its expected desktop.");
            string fixture = Path.GetFullPath(Path.Combine(fixtureDir, "hidden-electron-fixture.cjs"));
            string page = Path.GetFullPath(Path.Combine(fixtureDir, "counter.html"));
            var modes = new List<(string App, string Switch)> { ("WinForms", "default"), ("Electron", "default") };
            bool matrix = Environment.GetEnvironmentVariable("CU_P1_MATRIX") == "true";
            string? chrome = null;
            if (matrix)
            {
                chrome = new[] { Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86 }
                    .Select(folder => Path.Combine(Environment.GetFolderPath(folder), "Google", "Chrome", "Application", "chrome.exe"))
                    .FirstOrDefault(File.Exists) ?? throw new FileNotFoundException("The Chromium matrix needs the runner's installed Chrome.");
                modes.Add(("Chrome", "default"));
                modes.Add(("WebView2", "default"));
                if (hidden)
                {
                    foreach (string app in new[] { "Electron", "Chrome", "WebView2" })
                        modes.AddRange(new[] { "--disable-gpu", "--disable-gpu-compositing", "--disable-backgrounding-occluded-windows" }
                            .Select(option => (app, option)));
                }
            }
            foreach (var (app, option) in modes)
            {
                string title = app switch
                {
                    "Electron" => P1ElectronTitle,
                    "Chrome" => "Tangu A0 counter",
                    "WebView2" => "Tangu A0 WebView2",
                    _ => P1WinFormsTitle,
                };
                string profile = Path.Combine(scratch.FullName, $"{name}-{app}-{option}");
                Directory.CreateDirectory(profile);
                string ready = Path.Combine(profile, "ready.json");
                using var child = app switch
                {
                    "Electron" => P1Native.Start(name, electron, fixture, page, profile, ready, option),
                    "Chrome" => P1Native.Start(name, chrome!, [
                        "--no-first-run", "--no-default-browser-check", "--disable-sync", $"--user-data-dir={profile}",
                        "--window-size=720,520", "--window-position=40,60", $"--app={new Uri(page).AbsoluteUri}",
                        .. option == "default" ? Array.Empty<string>() : new[] { option },
                    ]),
                    "WebView2" => P1Native.Start(name, Environment.ProcessPath!, "p1-webview", page, profile, option),
                    _ => P1Native.Start(name, Environment.ProcessPath!, "p1-winforms"),
                };
                try
                {
                    IntPtr window = WaitForWindow(child, title);
                    if (app == "Electron" && !SpinWait.SpinUntil(() => File.Exists(ready), 6000))
                        throw new InvalidOperationException("Electron did not report navigation complete.");
                    P1Native.VerifyWindowOnThreadDesktop(window, child.Id);
                    if (!hidden) VerifyExposedCounter(window);
                    foreach (string method in new[] { "PrintWindow(0)", "PrintWindow(2)", "WGC", "BitBlt" })
                        trials.Add(ProbeSamples(name, hidden, app, option, method, window, child, initial, wgc, profile, resultDir));
                }
                catch (Exception error)
                {
                    failures.Add($"{name}/{app}/{option}: {error}");
                    Console.Error.WriteLine($"{name}/{app}/{option}: {error.Message}");
                }
                finally
                {
                    if (!child.HasExited)
                    {
                        child.Kill(entireProcessTree: true);
                        if (!child.WaitForExit(5000)) throw new TimeoutException("Owned fixture did not terminate.");
                    }
                    if (app == "WebView2")
                    {
                        string path = WebViewStartupLog(profile);
                        string[] stages = File.Exists(path) ? File.ReadAllLines(path) : [];
                        webViewStartup.Add(new(name, option, stages));
                        string summary = stages.Length == 0 ? "no startup markers" : string.Join("; ", stages);
                        Console.WriteLine($"P1 {name}/WebView2/{option} startup: {summary}");
                    }
                }
            }
        }
    }

    private static P1Trial ProbeSamples(string desktop, bool hidden, string app, string option, string method, IntPtr window,
        Process child, string input, string wgc, string profile, string output)
    {
        var samples = new List<P1Sample>();
        var bounds = Native.Bounds(window);
        for (int i = 0; i < 6; i++)
        {
            P1Native.VerifyWindowOnThreadDesktop(window, child.Id);
            if (P1Native.ThreadDesktopName() != desktop || P1Native.InputDesktopName() != input)
                throw new InvalidOperationException("Desktop identity changed during sampling.");
            var timer = Stopwatch.StartNew();
            Bitmap? bitmap = null;
            bool success = false;
            string? error = null;
            try
            {
                if (method == "WGC")
                {
                    string pixels = Path.Combine(profile, "wgc.raw");
                    string reason = Path.Combine(profile, "wgc-error.txt");
                    File.Delete(pixels);
                    File.Delete(reason);
                    using var capture = P1Native.Start(desktop, wgc, window.ToInt64().ToString(), child.Id.ToString(),
                        bounds.Width.ToString(), bounds.Height.ToString(), pixels, reason);
                    if (!capture.WaitForExit(5000))
                    {
                        capture.Kill(entireProcessTree: true);
                        capture.WaitForExit(1000);
                        error = "helper timed out";
                    }
                    else if (capture.ExitCode != 0 || !File.Exists(pixels))
                        error = File.Exists(reason) ? File.ReadAllText(reason).Trim() : $"helper exit {capture.ExitCode}";
                    else
                    {
                        bitmap = LoadPixels(pixels, bounds.Size);
                        success = true;
                    }
                    File.Delete(pixels);
                }
                else if (method == "BitBlt")
                    bitmap = P1Native.Blit(bounds, out success);
                else
                    bitmap = Native.Capture(window, bounds.Size, method == "PrintWindow(0)" ? 0u : 2u, out success, out _);
                double ms = timer.Elapsed.TotalMilliseconds;
                int? counter = success && bitmap is not null ? ReadCounter(bitmap) : null;
                int? age = counter is int tick ? Age(tick, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) : null;
                if (counter is not null && (i == 0 || i == 5))
                    bitmap!.Save(Path.Combine(output, $"{(hidden ? "hidden" : "input")}-{app}-{option}-{method}-{i}.png"), ImageFormat.Png);
                samples.Add(new(counter, age, ms, error ?? (!success ? "call failed" : Describe(bitmap!, counter))));
            }
            finally { bitmap?.Dispose(); }
            Thread.Sleep(220);
        }
        var fresh = samples.Where(sample => sample.AgeMs is >= 0 and <= 1000).ToArray();
        bool updates = fresh.Select(sample => sample.Counter).Distinct().Count() >= 3 &&
            samples[0].AgeMs is >= 0 and <= 1000 && samples[^1].AgeMs is >= 0 and <= 1000;
        Console.WriteLine($"P1 {(hidden ? "hidden" : "input")} {app}/{option} {method}: {fresh.Length}/{samples.Count} fresh; {string.Join("; ", samples.Select(s => s.Output).Distinct())}");
        return new(desktop, app, option, method, updates, fresh.Length, Median(samples.Select(sample => sample.CallMs)), samples);
    }

    private static Bitmap LoadPixels(string file, Size size)
    {
        byte[] pixels = File.ReadAllBytes(file);
        if (pixels.Length != size.Width * size.Height * 4) throw new InvalidOperationException("WGC pixel length differs from fixture bounds.");
        var bitmap = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppRgb);
        var data = bitmap.LockBits(new Rectangle(Point.Empty, size), ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
        try
        {
            for (int row = 0; row < size.Height; row++)
                Marshal.Copy(pixels, row * size.Width * 4, data.Scan0 + row * data.Stride, size.Width * 4);
        }
        finally { bitmap.UnlockBits(data); }
        return bitmap;
    }

    private static string Describe(Bitmap bitmap, int? counter)
    {
        if (counter is not null) return "counter";
        Color[] sample = new[] { 1, 2, 3 }.SelectMany(x => new[] { 1, 2, 3 }
            .Select(y => bitmap.GetPixel(bitmap.Width * x / 4, bitmap.Height * y / 4))).ToArray();
        if (sample.All(c => c.R <= 2 && c.G <= 2 && c.B <= 2)) return "black sampled grid";
        if (sample.All(c => c.R >= 253 && c.G >= 253 && c.B >= 253)) return "white sampled grid";
        return "unrecognized content";
    }

    private sealed class P1CounterForm : Form
    {
        private readonly System.Windows.Forms.Timer timer = new() { Interval = 100 };
        internal P1CounterForm()
        {
            Text = P1WinFormsTitle;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            Bounds = new Rectangle(40, 60, 720, 520);
            DoubleBuffered = true;
            timer.Tick += (_, _) => Invalidate();
            timer.Start();
        }

        protected override void OnPaint(PaintEventArgs e) => PaintCounter(e.Graphics);

        protected override void WndProc(ref Message message)
        {
            if (message.Msg is 0x0317 or 0x0318 && message.WParam != IntPtr.Zero)
            {
                using var target = Graphics.FromHdc(message.WParam);
                PaintCounter(target);
                return;
            }
            base.WndProc(ref message);
        }

        private void PaintCounter(Graphics target)
        {
            target.Clear(Color.FromArgb(25, 64, 128));
            int tick = (int)(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() / 100 & 65535);
            Draw(StartColor, 24, 24);
            for (int bit = 0; bit < 16; bit++) Draw((tick & (1 << bit)) != 0 ? OneColor : ZeroColor, 48 + bit * 20, 20);
            Draw(EndColor, 368, 24);
            void Draw(Color color, int x, int width) { using var brush = new SolidBrush(color); target.FillRectangle(brush, x, 80, width, 48); }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) timer.Dispose();
            base.Dispose(disposing);
        }
    }
}
