using System.Diagnostics;
using System.IO;
using System.Windows;
using Microsoft.Win32;
using System.Windows.Threading;

namespace Novora.Maintenance;

internal sealed partial class MaintenanceWindow : Window
{
    private readonly MaintenanceOperation operation;
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromMilliseconds(500) };
    public int ExitCode { get; private set; } = 1;

    internal MaintenanceWindow(MaintenanceOperation operation)
    {
        InitializeComponent();
        ApplyTheme();
        this.operation = operation;
        timer.Tick += (_, _) => UpdateView();
        Loaded += (_, _) =>
        {
            try { operation.Start(); timer.Start(); UpdateView(); }
            catch (Exception error) { operation.FailStart(error); UpdateView(); }
        };
    }

    private void ApplyTheme()
    {
        var dark = SystemPrefersDark();
        Resources.MergedDictionaries[0] = new ResourceDictionary
        {
            Source = new Uri(dark ? "/Themes/Tokens.Dark.xaml" : "/Themes/Tokens.Light.xaml", UriKind.Relative)
        };
    }

    private static bool SystemPrefersDark()
    {
        var requested = Environment.GetEnvironmentVariable("NOVORA_UI_THEME");
        if (requested?.Equals("dark", StringComparison.OrdinalIgnoreCase) == true) return true;
        if (requested?.Equals("light", StringComparison.OrdinalIgnoreCase) == true) return false;
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            return key?.GetValue("AppsUseLightTheme") is int value && value == 0;
        }
        catch (Exception error) when (error is UnauthorizedAccessException or InvalidOperationException or ArgumentException)
        {
            return false;
        }
    }

    private void Logs_Click(object sender, RoutedEventArgs e)
    {
        var path = Path.Combine(operation.DataRoot, "logs");
        Directory.CreateDirectory(path);
        Process.Start(new ProcessStartInfo("explorer.exe", path) { UseShellExecute = true });
    }

    private void Retry_Click(object sender, RoutedEventArgs e)
    {
        RetryButton.IsEnabled = false;
        operation.RetryCurrentStep();
        timer.Start();
        UpdateView();
    }

    private void Close_Click(object sender, RoutedEventArgs e)
    {
        if (operation.AwaitingDecision) operation.ExitAfterFailure();
        else if (operation.Finished) Close();
    }

    private void Window_Closing(object? sender, System.ComponentModel.CancelEventArgs e)
    {
        if (!operation.Finished) e.Cancel = true;
    }

    private void UpdateView()
    {
        operation.Refresh();
        Heading.Text = $"{StageTitle(operation.Stage)} · {operation.Item}";
        var progressTotal = operation.BytesTotal > 0 ? operation.BytesTotal :
            operation.FilesTotal > 0 ? operation.FilesTotal : operation.Total;
        var progressCurrent = operation.BytesTotal > 0 ? operation.BytesCurrent :
            operation.FilesTotal > 0 ? operation.FilesCurrent : operation.Current;
        Progress.IsIndeterminate = progressTotal <= 0;
        if (!Progress.IsIndeterminate) Progress.Value = Math.Clamp(progressCurrent * 100d / progressTotal, 0, 100);

        var count = operation.FilesTotal > 0
            ? $" · 文件 {operation.FilesCurrent} / {operation.FilesTotal}"
            : operation.Total > 0 ? $" · {operation.Current} / {operation.Total}" : "";
        var size = operation.BytesCurrent > 0 && operation.Stage == "backup"
            ? $" · 备份文件 {FormatBytes(operation.BytesCurrent)}"
            : operation.Stage == "deploy" && operation.BytesTotal > 0
                ? $" · 字节 {FormatBytes(operation.BytesCurrent)} / {FormatBytes(operation.BytesTotal)}" : "";
        var health = operation.Stage == "health"
            ? $" · 健康检查第 {operation.HealthAttempt} 次，剩余 {operation.CurrentHealthRemainingSeconds} 秒 · 最近响应：{operation.LastResponse}" : "";
        Status.Text = $"{StatusTitle(operation.Status)}{count}{size}{health}";
        var preflightReport = string.IsNullOrWhiteSpace(operation.PreflightReport) ? "" : $"\r\n\r\n{operation.PreflightReport}";
        Detail.Text = operation.Finished && operation.Status == "failed"
            ? $"失败步骤：{operation.Item}\r\n{operation.Message}\r\n日志目录：{Path.Combine(operation.DataRoot, "logs")}{(operation.HasRecoveryCommand ? $"\r\n管理员 PowerShell 回退命令：\r\n{operation.RecoveryCommand}" : "")}{preflightReport}"
            : operation.AwaitingDecision
                ? $"当前步骤失败，维护进程正在等待你的选择。{(operation.CanRetry ? "可以只重试此失败步骤。" : "此步骤不满足安全重试条件，请结束操作后处理。")}\r\n{operation.Message}\r\n日志目录：{Path.Combine(operation.DataRoot, "logs")}{(operation.HasRecoveryCommand ? $"\r\n管理员 PowerShell 回退命令：\r\n{operation.RecoveryCommand}" : "")}{preflightReport}"
                : $"当前步骤不可中断 · 阶段耗时 {operation.CurrentStageElapsedSeconds} 秒{(operation.StageTimeoutSeconds > 0 ? $" / 上限 {operation.StageTimeoutSeconds} 秒" : "")} · {(operation.IsProgressStale ? "超过 3 秒未收到事件，仍在等待子进程响应" : "进度每秒刷新")}\r\n当前操作：{operation.Item}{(string.IsNullOrWhiteSpace(operation.Message) ? "" : " · " + operation.Message)}\r\n日志目录：{Path.Combine(operation.DataRoot, "logs")}{preflightReport}";
        RetryButton.IsEnabled = operation.CanRetry;
        CloseButton.Content = operation.AwaitingDecision ? "结束操作" : "关闭";
        CloseButton.IsEnabled = operation.AwaitingDecision || operation.Finished && operation.Status == "failed";
        if (operation.Finished)
        {
            ExitCode = operation.ExitCode;
            timer.Stop();
            if (operation.Status == "succeeded") Close();
        }
    }

    private static string FormatBytes(long bytes) => bytes < 1024 * 1024
        ? $"{bytes / 1024d:0.0} KB" : $"{bytes / (1024d * 1024):0.0} MB";

    private static string StageTitle(string stage) => stage switch
    {
        "preflight" => "安装检查", "protection" => "数据库保护备份", "backup" => "数据库备份",
        "upgrade" => "升级准备", "deploy" => "部署程序文件", "repair" => "修复程序与服务注册",
        "recovery" => "恢复服务状态", "health" => "健康检查", "runtime" => "运行库安装",
        "database" => "数据库配置", "service" => "Windows 服务", "shortcuts" => "快捷方式",
        "cleanup" => "暂存清理", "complete" => "完成", "install" => "安装维护", _ => "安装维护"
    };

    private static string StatusTitle(string status) => status switch
    {
        "running" => "进行中", "succeeded" => "已完成", "failed" => "未完成", _ => "等待状态"
    };
}
