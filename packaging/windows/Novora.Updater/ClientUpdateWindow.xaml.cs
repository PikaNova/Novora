using System.ComponentModel;
using System.Diagnostics;
using System.Text.Json;
using System.Windows;
using System.Windows.Threading;
using Novora.Update;

namespace Novora.Updater;

// This standalone user-session window observes the elevated worker. It does not
// own the maintenance transaction and remains alive if the control center exits.
public partial class ClientUpdateWindow : Window
{
    private readonly string root;
    private readonly string[] workerArguments;
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromMilliseconds(350) };
    private Process? worker;
    private bool finished;
    private DateTimeOffset workerStartedAt;
    private string? requestedTheme;

    public int ExitCode { get; private set; } = 1;

    private ClientUpdateWindow(string root, string[] workerArguments)
    {
        this.root = root;
        this.workerArguments = workerArguments;
        InitializeComponent();
        requestedTheme = Environment.GetEnvironmentVariable("NOVORA_UI_THEME");
        ApplyTheme();
        Loaded += async (_, _) => await StartWorkerAsync();
        timer.Tick += (_, _) => ReadProgress();
    }

    public static int Run(string root, string[] workerArguments)
    {
        var application = new Application { ShutdownMode = ShutdownMode.OnMainWindowClose };
        var window = new ClientUpdateWindow(root, workerArguments);
        application.Run(window);
        return window.ExitCode;
    }

    private async Task StartWorkerAsync()
    {
        workerStartedAt = DateTimeOffset.UtcNow;
        var start = new ProcessStartInfo(Environment.ProcessPath ?? throw new InvalidOperationException("无法定位更新程序。"))
        {
            UseShellExecute = true,
            Verb = "runas",
            WindowStyle = ProcessWindowStyle.Hidden,
            WorkingDirectory = root
        };
        foreach (var argument in workerArguments) start.ArgumentList.Add(argument);
        try
        {
            worker = Process.Start(start) ?? throw new InvalidOperationException("无法启动管理员更新程序。请重试。 ");
        }
        catch (Win32Exception error) when (error.NativeErrorCode == 1223)
        {
            Finish(1, "已取消管理员授权", "没有替换客户端文件，当前版本仍可使用。", "warning");
            return;
        }
        catch (Exception error)
        {
            Finish(1, "更新程序未启动", error.Message, "error");
            return;
        }

        timer.Start();
        await worker.WaitForExitAsync();
        timer.Stop();
        ReadProgress();
        var state = ReadClientState();
        var result = ReadResult();
        ExitCode = worker.ExitCode;
        if (worker.ExitCode == 0 || state?.Phase == "succeeded")
            Finish(0, "客户端更新完成", state?.Detail ?? "新版控制中心已启动并确认版本。", "success");
        else if (worker.ExitCode == 2 || state?.Phase == "repair-required")
            Finish(worker.ExitCode, "客户端需要修复", result ?? state?.Detail ?? "旧文件恢复未完成，请使用恢复入口。", "error");
        else if (state?.Phase is "failed" or "rolled-back")
            Finish(worker.ExitCode, "客户端更新未完成", result ?? state.Detail, "warning");
        else
            Finish(worker.ExitCode, "客户端更新失败", result ?? "请查看更新记录并重试。", "error");
    }

    private void ReadProgress()
    {
        try
        {
            var path = Path.Combine(root, "updater", "progress.json");
            if (!File.Exists(path) || File.GetLastWriteTimeUtc(path) < workerStartedAt.UtcDateTime) return;
            var value = JsonSerializer.Deserialize<UpdateProgress>(UpdatePackage.ReadBounded(path, 16 * 1024), UpdatePackage.Json);
            if (value is null) return;
            Heading.Text = value.Item;
            Status.Text = value.Total is > 0 ? $"处理中 · {value.Current} / {value.Total}" : "处理中 · 请稍候";
            Progress.IsIndeterminate = value.Total is not > 0;
            if (value.Total is > 0)
            {
                Progress.Maximum = value.Total.Value;
                Progress.Value = Math.Clamp(value.Current, 0, value.Total.Value);
            }
            Detail.Text = "控制中心和托盘会在替换前退出；更新程序与维护窗口相互独立，服务端和 PostgreSQL 不受客户端更新影响。";
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidDataException) { }
    }

    private UpdateState? ReadClientState()
    {
        try
        {
            var path = Path.Combine(root, "updater", "client-state.json");
            if (!File.Exists(path)) return null;
            var state = JsonSerializer.Deserialize<UpdateState>(UpdatePackage.ReadBounded(path, 64 * 1024), UpdatePackage.Json);
            return state?.Time >= workerStartedAt ? state : null;
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidDataException) { return null; }
    }

    private string? ReadResult()
    {
        try
        {
            var path = Path.Combine(root, "updater", "result.json");
            if (!File.Exists(path)) return null;
            using var document = JsonDocument.Parse(UpdatePackage.ReadBounded(path, 32 * 1024));
            if (!document.RootElement.TryGetProperty("time", out var time) ||
                !time.TryGetDateTimeOffset(out var writtenAt) || writtenAt < workerStartedAt) return null;
            return document.RootElement.TryGetProperty("error", out var error) ? error.GetString() : null;
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidDataException) { return null; }
    }

    private void ApplyTheme()
    {
        var dark = requestedTheme?.Equals("dark", StringComparison.OrdinalIgnoreCase) == true;
        if (requestedTheme is null or "")
        {
            try
            {
                using var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
                dark = key?.GetValue("AppsUseLightTheme") is int value && value == 0;
            }
            catch (Exception error) when (error is UnauthorizedAccessException or InvalidOperationException or ArgumentException) { }
        }
        Resources.MergedDictionaries[0] = new ResourceDictionary
        {
            Source = new Uri(dark ? "/Themes/Tokens.Dark.xaml" : "/Themes/Tokens.Light.xaml", UriKind.Relative)
        };
    }

    private void Finish(int exitCode, string title, string message, string tone)
    {
        finished = true;
        ExitCode = exitCode;
        Heading.Text = title;
        Status.Text = tone switch { "success" => "已完成", "warning" => "已回退或取消", _ => "需要处理" };
        Detail.Text = message;
        Progress.IsIndeterminate = false;
        Progress.Value = tone == "success" ? 100 : 0;
        CloseButton.IsEnabled = true;
        CloseButton.Focus();
    }

    private void Close_Click(object sender, RoutedEventArgs e) => Close();

    protected override void OnClosing(CancelEventArgs e)
    {
        if (!finished)
        {
            e.Cancel = true;
            WindowState = WindowState.Minimized;
            Status.Text = "更新仍在进行，窗口已最小化；请从任务栏恢复查看。";
        }
        base.OnClosing(e);
    }
}
