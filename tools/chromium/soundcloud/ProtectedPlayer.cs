// One public SoundCloud widget in a private WebView2 session. The renderer
// never sees a native bridge, a Prism profile, an IPC pipe or a file URL.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

internal sealed class ProtectedPlayer : ApplicationContext {
    const string Page = "https://prism-audio.invalid/";
    const string Player = "https://w.soundcloud.com/player/";
    readonly Dictionary<int, TaskCompletionSource<bool>> pending = new Dictionary<int, TaskCompletionSource<bool>>();
    readonly Timer timer = new Timer { Interval = 400 };
    CoreWebView2Environment environment;
    CoreWebView2Controller controller;
    CoreWebView2 view;
    string widget, html;
    IntPtr owner;
    uint processId;
    int serial;
    bool stopped, reading;
    Rectangle bounds;

    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr handle, out uint id);

    bool HasParent() {
        uint id;
        return GetWindowThreadProcessId(owner, out id) != 0 && id == processId;
    }

    void End(bool failure) {
        if (stopped) return;
        stopped = true;
        timer.Stop();
        foreach (var reply in new List<TaskCompletionSource<bool>>(pending.Values)) reply.TrySetResult(false);
        if (controller != null) controller.Close();
        Environment.ExitCode = failure ? 1 : 0;
        ExitThread();
    }

    static void Send(string message) {
        Console.WriteLine(message);
        Console.Out.Flush();
    }

    // Only the URL, verb and resource type go through the ordinary Shield
    // decision. Never read a request body, cookie, response or media buffer.
    async Task<bool> Allowed(CoreWebView2WebResourceRequestedEventArgs e) {
        string url = e.Request.Uri;
        string method = e.Request.Method;
        if (pending.Count >= 128 || url.Length > 16384 || !url.StartsWith("https://", StringComparison.Ordinal) ||
            !Regex.IsMatch(method, @"\A(GET|OPTIONS|HEAD|POST)\z")) return false;
        int id = ++serial;
        var reply = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        pending.Add(id, reply);
        try {
            Send("request " + id + " " + e.ResourceContext + " " + method + " " +
                Convert.ToBase64String(Encoding.UTF8.GetBytes(url)));
            return await Task.WhenAny(reply.Task, Task.Delay(10500)) == reply.Task && reply.Task.Result;
        } finally { pending.Remove(id); }
    }

    CoreWebView2WebResourceResponse Response(int code, string content) {
        var stream = new MemoryStream(Encoding.UTF8.GetBytes(content));
        return environment.CreateWebResourceResponse(stream, code, code == 200 ? "OK" : "Forbidden",
            "Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer");
    }

    async void Request(object sender, CoreWebView2WebResourceRequestedEventArgs e) {
        var deferral = e.GetDeferral();
        try {
            if (e.Request.Uri == Page && e.ResourceContext == CoreWebView2WebResourceContext.Document &&
                e.Request.Method == "GET") e.Response = Response(200, html);
            else if (!stopped && await Allowed(e) && !stopped) e.Request.Headers.SetHeader("Sec-GPC","1");
            else if (!stopped) e.Response = Response(403, "");
        } catch { End(true); }
        finally { try { deferral.Complete(); } catch { End(true); } }
    }

    void Layout() {
        if (controller == null || stopped) return;
        if (!bounds.IsEmpty) {
            controller.Bounds = bounds;
            controller.NotifyParentWindowPositionChanged();
        }
        controller.IsVisible = !bounds.IsEmpty;
    }

    async Task Open(string path, double volume) {
        if (!Regex.IsMatch(path, @"\A/[a-zA-Z0-9_-]{1,120}/[a-zA-Z0-9_-]{1,240}\z") ||
            !HasParent() || widget != null || volume < 0 || volume > 1 || double.IsNaN(volume)) throw new ArgumentException();
        widget = Player + "?url=" + Uri.EscapeDataString("https://soundcloud.com" + path) +
            "&auto_play=false&visual=true&sharing=false&buying=false&download=false&show_comments=false";
        using (var file = Assembly.GetExecutingAssembly().GetManifestResourceStream("Widget.html"))
        using (var reader = new StreamReader(file)) {
            html = reader.ReadToEnd().Replace("@widget@", widget.Replace("&","&amp;"))
                .Replace("@nonce@", Guid.NewGuid().ToString("N")).Replace("@volume@", volume.ToString(CultureInfo.InvariantCulture));
        }
        var options = new CoreWebView2EnvironmentOptions("--disable-background-networking --disable-breakpad --disable-sync");
        string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Prism Chromium", "SoundCloud Player");
        environment = await CoreWebView2Environment.CreateAsync(null, data, options);
        if (stopped || !HasParent()) return;
        var settings = environment.CreateCoreWebView2ControllerOptions();
        settings.IsInPrivateModeEnabled = true;
        controller = await environment.CreateCoreWebView2ControllerAsync(owner, settings);
        if (stopped) { controller.Close(); return; }
        controller.DefaultBackgroundColor = Color.Transparent;
        view = controller.CoreWebView2;
        view.Settings.AreHostObjectsAllowed = false;
        view.Settings.IsWebMessageEnabled = false;
        view.Settings.AreDevToolsEnabled = false;
        view.Settings.AreDefaultContextMenusEnabled = false;
        view.Settings.AreDefaultScriptDialogsEnabled = false;
        view.Settings.IsStatusBarEnabled = false;
        view.Settings.IsZoomControlEnabled = false;
        view.Settings.IsPasswordAutosaveEnabled = false;
        view.Settings.IsGeneralAutofillEnabled = false;
        view.NewWindowRequested += (s,e) => e.Handled = true;
        view.PermissionRequested += (s,e) => e.State = CoreWebView2PermissionState.Deny;
        view.DownloadStarting += (s,e) => e.Cancel = true;
        view.NavigationStarting += (s,e) => e.Cancel = e.Uri != Page;
        view.FrameNavigationStarting += (s,e) => e.Cancel = e.Uri != widget && e.Uri != "about:blank";
        view.ProcessFailed += (s,e) => End(true);
        view.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        view.WebResourceRequested += Request;
        Layout();
        view.Navigate(Page);
        timer.Tick += ReadState;
        timer.Start();
    }

    async void ReadState(object sender, EventArgs e) {
        if (reading || stopped) return;
        reading = true;
        try {
            if (!HasParent()) { End(false); return; }
            if (view.Source != Page) return;
            string state = await view.ExecuteScriptAsync("typeof snapshot==='function'?snapshot():null");
            if (!stopped && view.Source == Page && state.Length <= 4096 && state.StartsWith("{") &&
                state.IndexOfAny(new char[]{'\r','\n'}) < 0) Send("state " + state);
        } catch { End(true); }
        finally { reading = false; }
    }

    async void Command(string line) {
        try {
            if (line == null || line == "stop") { End(false); return; }
            if (stopped || line.Length > 512) return;
            string[] p = line.Split(' ');
            if (p[0] == "open" && p.Length == 3) {
                await Open(p[1], double.Parse(p[2], CultureInfo.InvariantCulture));
            } else if (p[0] == "allow" && p.Length == 3) {
                TaskCompletionSource<bool> reply;
                if (pending.TryGetValue(int.Parse(p[1]), out reply)) reply.TrySetResult(p[2] == "1");
            } else if (p[0] == "prepare") {
                // WebView2 needs a laid-out surface for its first media
                // sample. Keep it outside the client area while starting.
                bounds = new Rectangle(-384, -184, 380, 181);
                Layout();
            } else if (p[0] == "hide") {
                bounds = Rectangle.Empty;
                Layout();
            } else if (p[0] == "show" && p.Length == 5) {
                var rect = new Rectangle(int.Parse(p[1]), int.Parse(p[2]), int.Parse(p[3]), int.Parse(p[4]));
                if (rect.X < 0 || rect.Y < 0 || rect.Right > 65536 || rect.Bottom > 65536 ||
                    rect.Width < 1 || rect.Height < 1 || rect.Width > 4096 || rect.Height > 4096) return;
                bounds = rect;
                Layout();
            } else if (view != null && view.Source == Page && p.Length == 2 &&
                       Regex.IsMatch(p[0], @"\A(play|pause|mute|volume|seek)\z")) {
                double val = double.Parse(p[1], CultureInfo.InvariantCulture);
                if (val >= 0 && val <= 1) await view.ExecuteScriptAsync("transport('" + p[0] + "'," +
                    val.ToString(CultureInfo.InvariantCulture) + ")");
            }
        } catch { End(true); }
    }

    async void Listen() {
        try {
            while (!stopped) {
                string line = await Task.Run(() => Console.ReadLine());
                Command(line);
            }
        } catch { End(true); }
    }

    [STAThread]
    static void Main(string[] args) {
        CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args.Length != 2 || !Console.IsInputRedirected || !Console.IsOutputRedirected) return;
        var app = new ProtectedPlayer { owner = new IntPtr(long.Parse(args[0])), processId = uint.Parse(args[1]) };
        if (!app.HasParent()) return;
        System.Threading.SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
        app.Listen();
        Application.Run(app);
    }
}
