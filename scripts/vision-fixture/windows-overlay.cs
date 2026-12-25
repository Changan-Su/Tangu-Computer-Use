using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;

using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
public class WindowsOverlayFixture : Form {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left,Top,Right,Bottom; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd,out Rect rect);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetTopWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd,uint kind);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd,System.Text.StringBuilder buffer,int size);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd,int index);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window,IntPtr dc);
  [DllImport("gdi32.dll",SetLastError=true)] static extern bool BitBlt(IntPtr dst,int x,int y,int w,int h,IntPtr src,int sx,int sy,uint operation);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window,int attribute,out Rect rect,int length);
  [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr hwnd,int index,int value);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point screen);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd,int command);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd,IntPtr pid);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from,uint to,bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(uint pid);
  [DllImport("user32.dll")] static extern void keybd_event(byte key,byte scan,uint flags,UIntPtr extra);
  // Test setup, not the user: the helper's own mark (touches.rs OWN_INPUT) keeps it from making observations out of date.
  static readonly UIntPtr Setup = new UIntPtr(0x54435531);

  static void FocusOnDedicatedDesktop(WindowsOverlayFixture fixture) {
    if (Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true" ||
        Environment.GetEnvironmentVariable("CU_PARITY_DEDICATED_DESKTOP") != "true")
      throw new InvalidOperationException("Physical input requires a dedicated Windows desktop.");
    SetWindowLong(fixture.Handle,-20,GetWindowLong(fixture.Handle,-20)&~0x08000000);
    ShowWindow(fixture.Handle,9);
    // Alt+F24 grants the owned fixture the runner's foreground permission.
    keybd_event(0x12,0,0,Setup);
    keybd_event(0x87,0,0,Setup);
    keybd_event(0x87,0,2,Setup);
    keybd_event(0x12,0,2,Setup);
    Thread.Sleep(45);
    uint own=GetCurrentThreadId(), active=GetWindowThreadProcessId(GetForegroundWindow(),IntPtr.Zero);
    bool attached=active!=0 && own!=active && AttachThreadInput(own,active,true);
    try {
      SetForegroundWindow(fixture.Handle);
      fixture.Activate();
    } finally {
      if (attached) AttachThreadInput(own,active,false);
    }
  }

  static object Sample(WindowsOverlayFixture target, WindowsOverlayFixture cover) {
    Rect a; GetWindowRect(target.Handle,out a);
    Rect c = new Rect();
    if(cover!=null && DwmGetWindowAttribute(cover.Handle,9,out c,Marshal.SizeOf(typeof(Rect)))!=0)
      GetWindowRect(cover.Handle,out c);
    var overlay = IntPtr.Zero;
    var z=0; int overlayZ=-1,targetZ=-1,coverZ=-1;
    var cls = new System.Text.StringBuilder(140);
    for(var w=GetTopWindow(IntPtr.Zero);w!=IntPtr.Zero && z<1000;w=GetWindow(w,2),z++) {
      if(w==target.Handle) targetZ=z;
      if(cover!=null && w==cover.Handle) coverZ=z;
      if(!IsWindowVisible(w)) continue;
      cls.Clear();
      GetClassName(w,cls,cls.Capacity);
      if(cls.ToString()=="TanguComputerUseOverlay") { overlay=w; overlayZ=z; }
    }
    Rect o = new Rect();
    if(overlay!=IntPtr.Zero) GetWindowRect(overlay,out o);
    var clickPoint = target.ClickTarget.PointToScreen(new Point(target.ClickTarget.Width / 2, target.ClickTarget.Height / 2));
    int outside=0, covered=0, edgeLeft=0, edgeRight=0, pointerPixels=0;
    if(a.Left>=12 && a.Top>=12 && a.Right+12<=Screen.PrimaryScreen.Bounds.Right && a.Bottom+12<=Screen.PrimaryScreen.Bounds.Bottom) {
      const int border=12;
      using(var bmp=new Bitmap(a.Right-a.Left+border*2,a.Bottom-a.Top+border*2))
      using(var graphics=Graphics.FromImage(bmp)) {
                IntPtr screen=GetDC(IntPtr.Zero), dest=graphics.GetHdc();
        try { if(!BitBlt(dest,0,0,bmp.Width,bmp.Height,screen,a.Left-border,a.Top-border,0x40cc0020)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
        finally { graphics.ReleaseHdc(dest); ReleaseDC(IntPtr.Zero,screen); }
        for(int y=0;y<bmp.Height;y++)
        for(int x=0;x<bmp.Width;x++){
          var color=bmp.GetPixel(x,y);
          if(color.G<=105 || color.G-color.R<45 || color.G-color.B<32) continue;
          var sx=a.Left-border+x; var sy=a.Top-border+y;
          if(cover!=null && sx>=c.Left+5 && sx<c.Right-5 && sy>=c.Top+5 && sy<c.Bottom-5) covered++;
          else outside++;
          if(sx<a.Left+10) edgeLeft++;
          if(sx>=a.Right-10) edgeRight++;
          if(sx>=clickPoint.X && sx<clickPoint.X+30 && sy>=clickPoint.Y && sy<clickPoint.Y+40) pointerPixels++;
        }
      }
    }
    return new { a,o,c, overlay=overlay.ToInt64(), style=overlay==IntPtr.Zero ? 0 : GetWindowLong(overlay,-20), z=new[]{coverZ,overlayZ,targetZ}, outside,covered,edgeLeft,edgeRight,pointerPixels };
  }
  public readonly TextBox Input = new TextBox { Name = "ProbeEdit", AccessibleName = "ProbeEdit", Left = 30, Top = 40, Width = 190, Text = "original" };
  public readonly Button ClickTarget = new Button { Name = "ProbeClick", Text = "ProbeClick", Left = 28, Top = 115, Width = 100, Height = 32 };
  public int Clicks;
  public int Changes;
  public uint Dpi { get { return GetDpiForWindow(Handle); } }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get { var value = base.CreateParams; value.ExStyle |= 0x08000000; return value; } }
  WindowsOverlayFixture(int x, int y, Color marker, string title="Tangu Windows Overlay Fixture") {
    Text = title;
    StartPosition = FormStartPosition.Manual;
    Location = new Point(x, y);
    ClientSize = new Size(390,245);
    BackColor = marker;
    Input.TextChanged += (s,e) => Changes++;
    Controls.Add(Input);
    ClickTarget.Click += (s,e) => Clicks++;
    Controls.Add(ClickTarget);
  }
  static object Row(WindowsOverlayFixture f) {
    var point = f.ClickTarget.PointToScreen(new Point(f.ClickTarget.Width / 2, f.ClickTarget.Height / 2));
    return new {
      hwnd = f.Handle.ToInt64(), f.Dpi, input = f.Input.Text, f.Changes, f.Clicks,
      x = f.Left, y = f.Top, minimized = IsIconic(f.Handle),
      click = new { x=point.X, y=point.Y, control=f.ClickTarget.Handle.ToInt64(), hit=WindowFromPoint(point).ToInt64() }
    };
  }
  public static void Run(string state, string command, bool independent) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    var fg = GetForegroundWindow().ToInt64();
    var a = new WindowsOverlayFixture(45, independent ? 420 : 90, independent ? Color.Orange : Color.RoyalBlue);
    WindowsOverlayFixture cover = null;
    var serial = 0; object sample=null; bool granted=false;
    var timer = new System.Windows.Forms.Timer {Interval = 30};
    var json = new JavaScriptSerializer();
    Action write = () => {
      var line = json.Serialize(new {serial,sample,granted, a = Row(a), fg, foreground = GetForegroundWindow().ToInt64(), pid=System.Diagnostics.Process.GetCurrentProcess().Id, displays = Array.ConvertAll(Screen.AllScreens, s=> new {s.DeviceName, s.Primary, x=s.Bounds.X, y=s.Bounds.Y, w=s.Bounds.Width, h=s.Bounds.Height})});
      File.WriteAllText(state + ".tmp", line);
      if (File.Exists(state)) File.Replace(state + ".tmp",state,null); else File.Move(state + ".tmp",state);
    };
    Action<WindowsOverlayFixture> show = f => { f.Show(); f.Update(); };
    timer.Tick += (sender,args) => {
      if (File.Exists(command)) {
        string[] parts;
        try { parts = File.ReadAllText(command).Split(':'); } catch (IOException) { return; }
        int id;
        if (parts.Length == 2 && Int32.TryParse(parts[0],out id) && id > serial) {
          switch(parts[1]) {
            case "grant-helper-focus":
              FocusOnDedicatedDesktop(a);
              uint bridgePid;
              granted = UInt32.TryParse(Environment.GetEnvironmentVariable("CU_OVERLAY_HELPER_PID"), out bridgePid)
                && AllowSetForegroundWindow(bridgePid);
              break;
            case "sample": try { sample=Sample(a,cover); } catch(Exception ex) { Console.Error.WriteLine(ex); sample=new {error=ex.Message}; } break;
            case "move": a.Left+=420; a.Top+=250; a.Update(); break;
            case "partial-cover":
              cover=new WindowsOverlayFixture(a.Left-36,a.Top-25,Color.DarkViolet,"Tangu Windows Overlay Occluder");
              cover.ClientSize=new Size(105,a.Height+30);
              cover.TopMost=true;
              show(cover);
              break;
            case "uncover": cover.Close(); cover=null; break;
            case "minimize": a.WindowState = FormWindowState.Minimized; break;
            case "restore": ShowWindow(a.Handle,4); a.Update(); break;
            case "stall":
              serial=id;
              write();
              Thread.Sleep(12000);
              break;
            case "exit": Application.Exit(); return;
          }
          serial=id;
        }
      }
      try { write(); } catch (IOException) {}
    };
    show(a);

    timer.Start();
    Application.Run();
  }
}
