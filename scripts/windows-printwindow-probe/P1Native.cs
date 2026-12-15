using System.ComponentModel;
using System.Diagnostics;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

internal static class P1Native
{
    [DllImport("user32", EntryPoint = "CreateDesktopW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr attributes);
    [DllImport("user32", SetLastError = true)] internal static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32", SetLastError = true)] private static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32", SetLastError = true)] private static extern IntPtr GetThreadDesktop(uint id);
    [DllImport("user32", SetLastError = true)] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32", EntryPoint = "GetUserObjectInformationW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool DesktopInfo(IntPtr desktop, int index, StringBuilder name, uint length, out uint requiredLength);
    [DllImport("user32", SetLastError = true)] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32", SetLastError = true)] private static extern bool EnumDesktopWindows(IntPtr desktop, WindowCallback callback, IntPtr state);
    [DllImport("kernel32")] private static extern uint GetCurrentThreadId();
    [DllImport("kernel32")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
        bool inherit, uint creationFlags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo process);
    [DllImport("user32")] private static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32")] private static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32")] private static extern bool BitBlt(IntPtr target, int x, int y, int width, int height,
        IntPtr source, int sourceX, int sourceY, uint operation);
    private delegate bool WindowCallback(IntPtr window, IntPtr state);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        internal int Size;
        internal string? Reserved, Desktop, Title;
        internal uint X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        internal ushort Show, Reserved2Size;
        internal IntPtr Reserved2, StdIn, StdOut, StdErr;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        internal IntPtr Process, Thread;
        internal int Pid, Tid;
    }

    internal static IntPtr CreateDesktop(string name)
    {
        const uint fixtureAccess = 0x1 | 0x2 | 0x40 | 0x80; // read/create/enumerate/write
        IntPtr desktop = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, fixtureAccess, IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateDesktopW failed.");
        return desktop;
    }

    internal static void AttachThread(IntPtr desktop, string expected)
    {
        if (!SetThreadDesktop(desktop)) throw new Win32Exception(Marshal.GetLastWin32Error(), "SetThreadDesktop failed.");
        if (ThreadDesktopName() != expected) throw new InvalidOperationException("Capture thread is not on the requested desktop.");
    }

    private static string DesktopName(IntPtr desktop)
    {
        var name = new StringBuilder(128);
        if (desktop == IntPtr.Zero || !DesktopInfo(desktop, 2, name, (uint)(name.Capacity * 2), out _))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot read Win32 desktop name.");
        return name.ToString();
    }

    internal static string ThreadDesktopName() => DesktopName(GetThreadDesktop(GetCurrentThreadId()));

    internal static void VerifyWindowOnThreadDesktop(IntPtr window, int expectedPid)
    {
        uint thread = GetWindowThreadProcessId(window, out uint pid);
        if (thread == 0 || pid != (uint)expectedPid) throw new InvalidOperationException("The HWND no longer belongs to the owned fixture.");
        // A desktop handle belonging to another process is not queryable
        // on all builds. Enumerate using the capture thread's local handle.
        bool found = false;
        EnumDesktopWindows(GetThreadDesktop(GetCurrentThreadId()), (item, _) =>
        {
            found = item == window;
            return !found;
        }, IntPtr.Zero);
        if (!found) throw new InvalidOperationException("The owned fixture was not enumerated on the capture thread's desktop.");
    }

    internal static string InputDesktopName()
    {
        IntPtr desktop = OpenInputDesktop(0, false, 0x1);
        try { return DesktopName(desktop); }
        finally { if (desktop != IntPtr.Zero) CloseDesktop(desktop); }
    }

    internal static Process Start(string desktop, string executable, params string[] args)
    {
        executable = Path.GetFullPath(executable);
        var command = new StringBuilder(string.Join(" ", new[] { executable }.Concat(args).Select(Quote)));
        var startup = new StartupInfo { Size = Marshal.SizeOf<StartupInfo>(), Desktop = "WinSta0\\" + desktop };
        const uint noConsoleWindow = 0x08000000;
        if (!CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, false, noConsoleWindow,
            IntPtr.Zero, Path.GetDirectoryName(executable)!, ref startup, out var child))
            throw new Win32Exception(Marshal.GetLastWin32Error(), $"Cannot start owned {Path.GetFileName(executable)}.");
        try
        {
            Process result = Process.GetProcessById(child.Pid);
            _ = result.Handle;
            return result;
        }
        finally { CloseHandle(child.Thread); CloseHandle(child.Process); }
    }

    private static string Quote(string value)
    {
        if (value.Contains('"') || value.EndsWith('\\')) throw new ArgumentException("Unsupported fixture argument.");
        return '"' + value + '"';
    }

    internal static Bitmap Blit(Rectangle bounds, out bool success)
    {
        using var bitmap = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppRgb);
        using var graphics = Graphics.FromImage(bitmap);
        var destination = graphics.GetHdc();
        var source = GetDC(IntPtr.Zero);
        try
        {
            success = source != IntPtr.Zero && BitBlt(destination, 0, 0, bounds.Width, bounds.Height, source,
                bounds.X, bounds.Y, 0x00CC0020); // SRCCOPY from the current thread's desktop DC.
        }
        finally
        {
            if (source != IntPtr.Zero) ReleaseDC(IntPtr.Zero, source);
            graphics.ReleaseHdc(destination);
        }
        return (Bitmap)bitmap.Clone();
    }
}
