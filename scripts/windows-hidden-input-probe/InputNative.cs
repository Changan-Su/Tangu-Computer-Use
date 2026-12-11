using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

static class InputNative
{
    [StructLayout(LayoutKind.Sequential)]
    struct Rectangle { public int left, top, right, bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct GuiThread
    {
        public uint size, flags;
        public IntPtr active, focus, capture, menuOwner, moveSize, caret;
        public Rectangle caretRect;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Keyboard
    {
        public ushort virtualKey, scan;
        public uint flags, time;
        public UIntPtr extraInfo;
    }

    [StructLayout(LayoutKind.Explicit, Size = 32)]
    struct Payload
    {
        [FieldOffset(0)] public Keyboard keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct InputEvent
    {
        public uint type;
        public Payload data;
    }

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] internal static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiThread info);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder value, uint bytes, out uint needed);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, InputEvent[] events, int size);
    [DllImport("user32.dll", EntryPoint = "PostMessageW", ExactSpelling = true, SetLastError = true)]
    internal static extern bool Post(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    internal static string ActiveDesktop()
    {
        var handle = OpenInputDesktop(0, false, 0x0001);
        if (handle == IntPtr.Zero) throw new Win32Exception();
        try
        {
            var buffer = new StringBuilder(256);
            if (!GetUserObjectInformationW(handle, 2, buffer, 512, out _)) throw new Win32Exception();
            return buffer.ToString();
        }
        finally { Native.CloseDesktop(handle); }
    }

    internal static void RequireOwner(IntPtr window, int pid)
    {
        if (Native.GetWindowThreadProcessId(window, out var actualPid) == 0 || actualPid != pid)
            throw new InvalidOperationException("The supplied HWND is no longer owned by the fixture.");
    }

    internal static object TypeOnlyIntoVisible(FixtureState visible, char marker)
    {
        if (IntPtr.Size != 8) throw new PlatformNotSupportedException("This fixture requires a 64-bit input layout.");
        var hwnd = new IntPtr(visible.Window);
        var edit = new IntPtr(visible.Edit);
        var thread = Native.GetWindowThreadProcessId(hwnd, out var topOwner);
        var editThread = Native.GetWindowThreadProcessId(edit, out var editOwner);
        if (thread == 0 || editThread == 0 || topOwner != visible.Pid || editOwner != visible.Pid)
            return new { skipped = true, senderDesktop = Native.Desktop(), inputDesktop = ActiveDesktop(),
                foreground = GetForegroundWindow().ToInt64(), expected = visible.Window, topOwner, editOwner,
                reason = "The input fixture handles did not resolve to their known process from this desktop." };
        var info = new GuiThread { size = (uint)Marshal.SizeOf<GuiThread>() };
        var inputDesktop = ActiveDesktop();
        var foreground = GetForegroundWindow();
        if (inputDesktop != visible.Desktop || foreground != hwnd ||
            !GetGUIThreadInfo(thread, ref info) || info.focus != edit)
            return new { skipped = true, inputDesktop, foreground = foreground.ToInt64(), expected = visible.Window,
                focus = info.focus.ToInt64(), expectedEdit = visible.Edit, reason = "Fixture did not exclusively own foreground and editor focus." };

        var events = new[] { Character(marker, 4), Character(marker, 6) };
        if (GetForegroundWindow() != hwnd)
            return new { skipped = true, reason = "Foreground changed just before the native send." };

        var sent = SendInput((uint)events.Length, events, Marshal.SizeOf<InputEvent>());
        var error = sent == events.Length ? 0 : Marshal.GetLastWin32Error();
        return new { skipped = false, inputDesktop, senderDesktop = Native.Desktop(), foreground = foreground.ToInt64(), sent, error };
    }

    static InputEvent Character(char marker, uint flags) => new()
    {
        type = 1, data = new Payload { keyboard = new Keyboard { scan = marker, flags = flags } },
    };
}

