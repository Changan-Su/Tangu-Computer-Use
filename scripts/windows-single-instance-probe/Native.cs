using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

static class Native
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Startup
    {
        public uint size;
        public string? reserved, desktop, title;
        public uint x, y, xSize, ySize, xChars, yChars, fill, flags;
        public ushort show, cbReserved;
        public IntPtr reserved2, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo
    {
        public IntPtr process, thread;
        public uint pid, tid;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    internal static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr attributes);
    [DllImport("user32.dll")] internal static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")] internal static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll", SetLastError = true)] internal static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("kernel32.dll")] internal static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    internal static extern IntPtr FindWindowW(string? cls, string title);
    [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll", ExactSpelling = true)]
    internal static extern bool PostMessageW(IntPtr window, uint message, IntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder value, uint bytes, out uint needed);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int GetWindowTextW(IntPtr window, StringBuilder value, int count);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr handle);
    delegate bool Enumerate(IntPtr window, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool EnumDesktopWindows(IntPtr desktop, Enumerate callback, IntPtr data);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool CreateProcessW(string app, StringBuilder command, IntPtr procAttr, IntPtr threadAttr, bool inherit,
        uint flags, IntPtr environment, string? currentDirectory, ref Startup startup, out ProcessInfo process);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    internal static string Desktop()
    {
        var name = new StringBuilder(1024);
        if (!GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), 2, name, 2048, out _))
            throw new Win32Exception();
        return name.ToString();
    }

    internal static Child Start(string app, string desktop, string[] arguments)
    {
        static string Quote(string value)
        {
            if (value.Contains('"') || value.EndsWith('\\')) throw new InvalidOperationException("Unexpected fixture argument.");
            return "\"" + value + "\"";
        }
        var startup = new Startup { size = (uint)Marshal.SizeOf<Startup>(), desktop = @"winsta0\" + desktop };
        var command = new StringBuilder(string.Join(" ", arguments.Prepend(app).Select(Quote)));
        if (!CreateProcessW(app, command, IntPtr.Zero, IntPtr.Zero, false, 0x08000000,
            IntPtr.Zero, null, ref startup, out var process))
            throw new Win32Exception();
        CloseHandle(process.thread);
        return new Child(process.process, process.pid);
    }

    internal static List<string> WindowList(IntPtr desktop, string prefix)
    {
        var titles = new List<string>();
        Scan(desktop, prefix, (_, title) => titles.Add(title));
        return titles;
    }

    internal static void CloseWindows(IntPtr desktop, string prefix)
        => Scan(desktop, prefix, (window, _) => PostMessageW(window, 0x0010, IntPtr.Zero, IntPtr.Zero));

    private static void Scan(IntPtr desktop, string prefix, Action<IntPtr, string> match)
    {
        if (!prefix.StartsWith("Forsion P3 ", StringComparison.Ordinal))
            throw new InvalidOperationException("Only the uniquely named fixture windows may be observed or closed.");
        EnumDesktopWindows(desktop, (window, _) =>
        {
            var buffer = new StringBuilder(360);
            if (IsWindowVisible(window) && GetWindowTextW(window, buffer, buffer.Capacity) > 0)
            {
                var title = buffer.ToString();
                if (title.Contains(prefix, StringComparison.Ordinal)) match(window, title);
            }
            return true;
        }, IntPtr.Zero);
    }

    internal sealed class Child(IntPtr handle, uint id) : IDisposable
    {
        internal uint Id { get; } = id;
        internal bool Exited => WaitForSingleObject(handle, 0) == 0;
        internal uint? ExitCode => Exited && GetExitCodeProcess(handle, out var value) ? value : null;
        internal void Wait()
        {
            if (WaitForSingleObject(handle, 8000) != 0)
                throw new TimeoutException("The duplicate fixture did not exit in time.");
        }
        public void Dispose()
        {
            if (handle == IntPtr.Zero) return;
            if (!Exited)
            {
                TerminateProcess(handle, 0);
                WaitForSingleObject(handle, 3000);
            }
            CloseHandle(handle);
            handle = IntPtr.Zero;
        }
    }
}
