using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// Stand-in window for windows-touched.check.mjs. Every event says what it landed on: a row is "<tab>-<row>".
public class WindowsTouchedFixture : Form {
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int command);
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(uint pid);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    static readonly Rectangle Home = new Rectangle(60, 40, 560, 500);
    readonly string stateFile, commandFile;
    readonly ListBox list = new ListBox { Name = "rows", AccessibleName = "Rows", Location = new Point(20, 60), Size = new Size(260, 364), IntegralHeight = false, DrawMode = DrawMode.OwnerDrawFixed, ItemHeight = 28 };
    readonly Button tab = new Button { Text = "Switch tab", Location = new Point(20, 14), Size = new Size(120, 32) };
    readonly Button approve = new Button { Text = "Approve", Location = new Point(320, 60), Size = new Size(180, 36) };
    readonly Button change = new Button { Text = "Change content", Location = new Point(320, 120), Size = new Size(180, 36) };
    readonly Button[] twins = { new Button { Text = "Open", Location = new Point(320, 240), Size = new Size(85, 32) }, new Button { Text = "Open", Location = new Point(415, 240), Size = new Size(85, 32) } };
    readonly TextBox input = new TextBox { AccessibleName = "Fixture input", Location = new Point(320, 190), Size = new Size(180, 28) };
    readonly Form other = new Form { Text = "Forsion CU Other", StartPosition = FormStartPosition.Manual, Bounds = new Rectangle(660, 60, 300, 300) };
    readonly Timer timer = new Timer { Interval = 30 };
    readonly List<string> events = new List<string>();
    int serial;
    string name = "Alpha", written;

    WindowsTouchedFixture(string state, string command) {
        stateFile = state; commandFile = command;
        Text = "Forsion CU Touched"; StartPosition = FormStartPosition.Manual; Bounds = Home;
        Controls.AddRange(new Control[] { tab, list, approve, change, input, twins[0], twins[1] });
        for (var i = 0; i < 2; i++) { var n = i + 1; twins[i].Click += (s, e) => events.Add("button Open-" + n); }
        list.DrawItem += (s, e) => { e.DrawBackground(); if (e.Index >= 0) e.Graphics.DrawString((string)list.Items[e.Index], Font, Brushes.Black, e.Bounds); };
        list.MouseDown += (s, e) => { var i = list.IndexFromPoint(e.Location); events.Add("click " + (i < 0 ? "nothing" : list.Items[i])); };
        list.KeyDown += (s, e) => events.Add("key " + e.KeyCode + "@" + name);
        input.KeyDown += (s, e) => events.Add("key " + e.KeyCode + "@input");
        input.TextChanged += (s, e) => events.Add("text " + input.Text);
        tab.Click += (s, e) => { Fill(name == "Alpha" ? "Beta" : "Alpha"); events.Add("tab"); };
        approve.Click += (s, e) => events.Add("button " + approve.Text);
        change.Click += (s, e) => { approve.Text = "Delete"; Fill("Gamma"); events.Add("content"); };
        Fill("Alpha");
        timer.Tick += (s, e) => { Command(); Save(); };
        Shown += (s, e) => { other.Show(); ShowWindow(other.Handle, 9); Front(); timer.Start(); };
    }
    void Fill(string label) {
        name = label;
        list.BeginUpdate(); list.Items.Clear();
        for (var i = 1; i <= 60; i++) list.Items.Add(label + "-" + i);
        list.EndUpdate();
    }
    void Front() {
        // Runner bootstrap only: lets this window take the foreground between cells, never during an agent action.
        // A process started hidden also hides its first window, hence the explicit restore.
        ShowWindow(Handle, 9);
        keybd_event(0x87, 0, 0, UIntPtr.Zero); keybd_event(0x87, 0, 2, UIntPtr.Zero);
        SetForegroundWindow(Handle); Activate(); AllowSetForegroundWindow(0xffffffff);
    }
    void Command() {
        string text;
        try { using (var file = new FileStream(commandFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) text = new StreamReader(file).ReadToEnd(); } catch { return; }
        var parts = text.Split(':');
        int id;
        if (parts.Length != 2 || !int.TryParse(parts[0], out id) || id <= serial) return;
        if (parts[1] == "reset") { Bounds = Home; approve.Text = "Approve"; input.Text = ""; Fill("Alpha"); Front(); list.Focus(); list.SelectedIndex = 0; list.TopIndex = 0; events.Clear(); }
        if (parts[1] == "self") list.TopIndex = 6;
        if (parts[1] == "resize") Bounds = new Rectangle(90, 80, 520, 460);
        if (parts[1] == "close") Close();
        serial = id;
    }
    static int[] Box(Control c) { var p = c.PointToScreen(Point.Empty); return new[] { p.X, p.Y, c.Width, c.Height }; }
    void Save() {
        var state = new JavaScriptSerializer().Serialize(new Dictionary<string, object> {
            { "serial", serial }, { "pid", System.Diagnostics.Process.GetCurrentProcess().Id }, { "hwnd", Handle.ToInt64() }, { "front", GetForegroundWindow().ToInt64() },
            { "name", name }, { "top", list.TopIndex }, { "bounds", new[] { Left, Top, Width, Height } }, { "events", events.ToArray() },
            { "list", Box(list) }, { "tab", Box(tab) }, { "change", Box(change) }, { "input", Box(input) }, { "other", Box(other) } });
        if (state == written) return;
        try { File.WriteAllText(stateFile + ".tmp", state); File.Delete(stateFile); File.Move(stateFile + ".tmp", stateFile); written = state; } catch (IOException) { }
    }
    public static void Run(string state, string command) { Application.EnableVisualStyles(); Application.Run(new WindowsTouchedFixture(state, command)); }
}
