using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Windows;
using Novora.Update;

namespace Novora.Maintenance;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        var silent = args.Contains("--silent", StringComparer.OrdinalIgnoreCase);
        try
        {
            var invocation = Invocation.Parse(args);
            using var operation = new MaintenanceOperation(invocation);
            return invocation.Silent ? operation.RunHeadless() : RunWindow(operation);
        }
        catch (Exception error)
        {
            if (!silent) System.Windows.MessageBox.Show($"安装维护操作无法启动：{error.Message}", "Novora 安装维护", MessageBoxButton.OK, MessageBoxImage.Error);
            return 1;
        }
    }

    private static int RunWindow(MaintenanceOperation operation)
    {
        var window = new MaintenanceWindow(operation);
        var application = new System.Windows.Application();
        application.ShutdownMode = ShutdownMode.OnMainWindowClose;
        application.Run(window);
        return window.ExitCode;
    }
}
internal sealed record Invocation(string Runner, string InstallRoot, string DataRoot, string TargetVersion,
    bool Silent, bool LockAlreadyHeld, bool FullInstall, int TimeoutSeconds, string[] RunnerArguments)
{
    public static Invocation Parse(string[] args)
    {
        string Value(ref int index) => ++index < args.Length ? args[index] : throw new ArgumentException("维护宿主参数不完整。");
        string? runner = null, installRoot = null, dataRoot = null, targetVersion = null;
        var silent = false;
        var lockAlreadyHeld = false;
        var fullInstall = false;
        var repairOnly = false;
        var timeout = 2850;
        var separator = Array.IndexOf(args, "--");
        var optionEnd = separator < 0 ? args.Length : separator;
        for (var i = 0; i < optionEnd; i++)
        {
            switch (args[i])
            {
                case "--runner": runner = Value(ref i); break;
                case "--install-root": installRoot = Value(ref i); break;
                case "--data-root": dataRoot = Value(ref i); break;
                case "--target-version": targetVersion = Value(ref i); break;
                case "--timeout-seconds":
                    if (!int.TryParse(Value(ref i), out timeout) || timeout is < 60 or > 7200) throw new ArgumentException("维护超时范围无效。");
                    break;
                case "--silent": silent = true; break;
                case "--lock-already-held": lockAlreadyHeld = true; break;
                case "--full-install": fullInstall = true; break;
                case "--repair-only": repairOnly = true; break;
                default: throw new ArgumentException($"未知维护宿主参数：{args[i]}");
            }
        }
        if (separator < 0 || string.IsNullOrWhiteSpace(runner) || string.IsNullOrWhiteSpace(installRoot) || string.IsNullOrWhiteSpace(dataRoot))
            throw new ArgumentException("缺少 runner、安装目录、数据目录或脚本参数分隔符。");
        var runnerArguments = args[(separator + 1)..];
        runnerArguments = [.. runnerArguments, "-InstallRoot", installRoot, "-DataRoot", dataRoot, "-Headless"];
        // The host either acquired the shared mutex itself or the caller explicitly
        // guarantees it; nested runners therefore reuse that transaction lock.
        runnerArguments = [.. runnerArguments, "-LockAlreadyHeld"];
        if (fullInstall) runnerArguments = [.. runnerArguments, "-FullInstall"];
        if (repairOnly) runnerArguments = [.. runnerArguments, "-RepairOnly"];
        if (!string.IsNullOrWhiteSpace(targetVersion)) runnerArguments = [.. runnerArguments, "-TargetVersion", targetVersion];
        if (silent) runnerArguments = [.. runnerArguments, "-Silent"];
        return new(Path.GetFullPath(runner), Path.GetFullPath(installRoot), Path.GetFullPath(dataRoot), targetVersion ?? "",
            silent, lockAlreadyHeld, fullInstall, timeout, runnerArguments);
    }
}

internal sealed class MaintenanceOperation : IDisposable
{
    private static readonly JsonSerializerOptions ProgressJson = new() { PropertyNameCaseInsensitive = true };
    private readonly Invocation invocation;
    private readonly string progressPath = Path.Combine(Path.GetTempPath(), $"novora-maintenance-{Guid.NewGuid():N}.json");
    private readonly string controlPath = Path.Combine(Path.GetTempPath(), $"novora-maintenance-{Guid.NewGuid():N}.control");
    private readonly string decisionPath = Path.Combine(Path.GetTempPath(), $"novora-maintenance-{Guid.NewGuid():N}.decision");
    private readonly Stopwatch elapsed = new();
    private readonly Stopwatch logThrottle = new();
    private readonly List<EnvironmentFinding> preflightFindings = [];
    private Mutex? maintenanceMutex;
    private bool ownsMutex;
    private bool preflightBlocked;
    private Process? process;
    private readonly HashSet<int> descendantProcessIds = [];
    private DateTime? descendantsObservedUtc;
    private bool descendantsFailureLogged;
    private string lastLoggedState = "";
    public int ExitCode { get; private set; } = 1;
    public bool Finished { get; private set; }
    public string Stage { get; private set; } = "install";
    public string Item { get; private set; } = "正在启动安装维护操作";
    public string Status { get; private set; } = "running";
    public string Message { get; private set; } = "";
    public long BytesCurrent { get; private set; }
    public long BytesTotal { get; private set; }
    public int Current { get; private set; }
    public int Total { get; private set; }
    public int FilesCurrent { get; private set; }
    public int FilesTotal { get; private set; }
    public int HealthAttempt { get; private set; }
    public int HealthRemainingSeconds { get; private set; }
    public string LastResponse { get; private set; } = "尚未收到健康检查响应";
    public string DataRoot => invocation.DataRoot;
    public string PreflightReport => preflightFindings.Count == 0 ? "" :
        "环境预检报告：\r\n" + string.Join("\r\n", preflightFindings.Select(finding =>
            $"[{finding.Severity}] {finding.Message}" + (string.IsNullOrWhiteSpace(finding.Path) ? "" : $" ({finding.Path})")));
    private bool IsRepair => invocation.RunnerArguments.Contains("-RepairOnly", StringComparer.OrdinalIgnoreCase);
    public string RecoveryCommand => IsRepair
        ? $"\"{Path.Combine(invocation.InstallRoot, "NovoraMaintenance.exe")}\" --repair-only --runner \"{Path.Combine(invocation.InstallRoot, "install-runner.ps1")}\" --install-root \"{invocation.InstallRoot}\" --data-root \"{invocation.DataRoot}\" -- --Rollback"
        : $"powershell.exe -NoProfile -ExecutionPolicy Bypass -File \"{Path.Combine(invocation.InstallRoot, "install-runner.ps1")}\" -RecoveryOnly -Rollback -InstallRoot \"{invocation.InstallRoot}\" -DataRoot \"{invocation.DataRoot}\"";
    public bool HasRecoveryCommand => !invocation.RunnerArguments.Contains("-UninstallOnly", StringComparer.OrdinalIgnoreCase) &&
        (!preflightBlocked || preflightFindings.Any(finding => finding.Code is "install-recovery-required" or "updater-recovery-required" or "client-update-recovery-required"));
    public int ElapsedSeconds => (int)elapsed.Elapsed.TotalSeconds;
    public int StageElapsedSeconds { get; private set; }
    public int StageTimeoutSeconds { get; private set; }
    public int CurrentStageElapsedSeconds => StageElapsedSeconds + SecondsSinceLastEvent;
    public int CurrentHealthRemainingSeconds => Math.Max(0, HealthRemainingSeconds - SecondsSinceLastEvent);
    public bool IsProgressStale { get; private set; }
    public bool AwaitingDecision { get; private set; }
    public bool CanRetry { get; private set; }
    private DateTime lastEventUtc;
    private int SecondsSinceLastEvent => lastEventUtc == default
        ? (int)elapsed.Elapsed.TotalSeconds
        : Math.Max(0, (int)(DateTime.UtcNow - lastEventUtc).TotalSeconds);

    public MaintenanceOperation(Invocation invocation) => this.invocation = invocation;

    public void Start()
    {
        if (process is not null && !process.HasExited) throw new InvalidOperationException("维护操作已在运行。");
        if (!invocation.LockAlreadyHeld)
        {
            maintenanceMutex ??= new Mutex(false, @"Global\Novora.DatabaseMaintenance");
            try { ownsMutex = maintenanceMutex.WaitOne(0); } catch (AbandonedMutexException) { ownsMutex = true; }
            if (!ownsMutex) throw new InvalidOperationException("另一个安装、初始化、备份、恢复或更新操作正在执行，请稍后重试。");
        }
        elapsed.Restart();
        Finished = false;
        Status = "running";
        Message = "正在启动维护步骤";
        ExitCode = 1;
        try { File.Delete(progressPath); } catch (IOException) { }
        try { File.Delete(controlPath); } catch (IOException) { }
        try { File.Delete(decisionPath); } catch (IOException) { }
        if (TryRunPreflight()) return;
        var powershell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
        var start = new ProcessStartInfo(powershell) { UseShellExecute = false, CreateNoWindow = true,
            WorkingDirectory = invocation.InstallRoot };
        foreach (var argument in new[] { "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", invocation.Runner })
            start.ArgumentList.Add(argument);
        foreach (var argument in invocation.RunnerArguments) start.ArgumentList.Add(argument);
        start.Environment["NOVORA_PROGRESS_FILE"] = progressPath;
        if (!invocation.Silent)
        {
            start.Environment["NOVORA_MAINTENANCE_CONTROL_FILE"] = controlPath;
            start.Environment["NOVORA_MAINTENANCE_DECISION_FILE"] = decisionPath;
        }
        try { process = Process.Start(start) ?? throw new InvalidOperationException("未能启动安装维护 runner。"); }
        catch { ReleaseMutex(); throw; }
    }

    private bool TryRunPreflight()
    {
        var runnerArguments = invocation.RunnerArguments;
        var isFullInstall = runnerArguments.Contains("-FullInstall", StringComparer.OrdinalIgnoreCase);
        var isFullUpdate = runnerArguments.Contains("-FullUpdate", StringComparer.OrdinalIgnoreCase);
        if ((!isFullInstall && !isFullUpdate) || runnerArguments.Any(argument =>
                argument.Equals("-RepairOnly", StringComparison.OrdinalIgnoreCase) ||
                argument.Equals("-RecoveryOnly", StringComparison.OrdinalIgnoreCase) ||
                argument.Equals("-Rollback", StringComparison.OrdinalIgnoreCase) ||
                argument.Equals("-CleanupOnly", StringComparison.OrdinalIgnoreCase) ||
                argument.Equals("-ClearStagingOnly", StringComparison.OrdinalIgnoreCase) ||
                argument.Equals("-QuarantineStagingOnly", StringComparison.OrdinalIgnoreCase) ||
                argument.Equals("-UninstallOnly", StringComparison.OrdinalIgnoreCase)))
            return false;

        var profile = isFullUpdate ? OperationProfile.FullUpdate : OperationProfile.FullInstall;
        var result = EnvironmentPreflight.Scan(invocation.InstallRoot, invocation.DataRoot, profile);
        preflightFindings.AddRange(result.Findings);
        WritePreflightReport(profile, result.Findings);
        if (!result.HasBlockingFindings && !result.Findings.Any(finding => finding.Severity == EnvironmentSeverity.Recoverable)) return false;

        preflightBlocked = true;
        Status = "failed";
        Item = "环境预检未通过";
        Message = result.Summary;
        ExitCode = 1;
        Finished = true;
        AppendLog($"环境预检阻断完整维护操作：{result.Summary}");
        ReleaseMutex();
        return true;
    }

    private void WritePreflightReport(OperationProfile profile, IReadOnlyList<EnvironmentFinding> findings)
    {
        if (findings.Count == 0) return;
        try
        {
            var directory = Path.Combine(invocation.DataRoot, "logs");
            Directory.CreateDirectory(directory);
            var path = Path.Combine(directory, "maintenance-preflight.jsonl");
            foreach (var finding in findings)
            {
                var line = JsonSerializer.Serialize(new
                {
                    timestamp = DateTimeOffset.Now,
                    operation = profile.ToString(),
                    code = finding.Code,
                    severity = finding.Severity.ToString(),
                    message = finding.Message,
                    path = finding.Path
                });
                File.AppendAllText(path, line + Environment.NewLine, new System.Text.UTF8Encoding(false));
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    public void Refresh()
    {
        ReadProgress();
        if (process is null || Finished) return;
        CaptureDescendants();
        if (process.HasExited)
        {
            var remaining = descendantProcessIds.Where(ProcessTree.IsRunning).ToArray();
            if (remaining.Length > 0)
            {
                Status = "failed";
                descendantsObservedUtc ??= DateTime.UtcNow;
                var remainingElapsed = DateTime.UtcNow - descendantsObservedUtc.Value;
                if (remainingElapsed < TimeSpan.FromSeconds(10))
                {
                    Message = $"runner 已退出，正在等待 {remaining.Length} 个受管子进程结束（最多 10 秒）。";
                    if (!descendantsFailureLogged)
                    {
                        AppendLog(Message);
                        descendantsFailureLogged = true;
                    }
                    return;
                }

                foreach (var processId in remaining)
                {
                    try
                    {
                        using var child = Process.GetProcessById(processId);
                        child.Kill(entireProcessTree: true);
                    }
                    catch (ArgumentException) { }
                    catch (InvalidOperationException) { }
                    catch (System.ComponentModel.Win32Exception) { }
                }

                var terminationWait = Stopwatch.StartNew();
                while (terminationWait.Elapsed < TimeSpan.FromSeconds(2) && remaining.Any(ProcessTree.IsRunning))
                    Thread.Sleep(100);
                var survivors = remaining.Where(ProcessTree.IsRunning).ToArray();
                ExitCode = 1;
                Finished = true;
                Message = survivors.Length == 0
                    ? "runner 退出后仍有受管子进程残留，已结束进程树；维护未完成，请按回退命令恢复。"
                    : $"runner 退出后仍有 {survivors.Length} 个受管子进程无法结束；维护未完成，请先结束残留进程后按回退命令恢复。";
                AppendLog(Message);
                return;
            }
            descendantsObservedUtc = null;
            ExitCode = process.ExitCode;
            Finished = true;
            if (ExitCode == 0) Status = "succeeded";
            else
            {
                Status = "failed";
                if (string.IsNullOrWhiteSpace(Message) || Message == "正在启动维护步骤")
                    Message = "维护步骤失败。请查看 Novora 日志；升级中断时先使用匹配版本的恢复脚本回退。";
                AppendLog($"维护进程退出码 {ExitCode}：{Message}");
            }
            return;
        }
        var stageElapsed = CurrentStageElapsedSeconds;
        if (Status == "running" && StageTimeoutSeconds > 0 && stageElapsed >= StageTimeoutSeconds)
        {
            TerminateAfterTimeout($"维护阶段“{Item}”超过 {StageTimeoutSeconds} 秒上限，已请求结束进程树。");
            return;
        }
        if (elapsed.Elapsed.TotalSeconds >= invocation.TimeoutSeconds)
        {
            TerminateAfterTimeout($"维护操作超过 {invocation.TimeoutSeconds} 秒，已请求结束进程树。");
        }
    }

    private void TerminateAfterTimeout(string message)
    {
        try
        {
            CaptureDescendants();
            process?.Kill(entireProcessTree: true);
            if (process is not null && !process.WaitForExit(5000) && !process.HasExited ||
                descendantProcessIds.Any(ProcessTree.IsRunning))
            {
                Status = "failed";
                Message = message + "尚未确认整棵进程树退出，维护锁继续保持占用；请查看任务管理器与日志。";
                AppendLog(Message);
                return;
            }
        }
        catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException)
        {
            Status = "failed";
            Message = message + "结束进程树失败，维护锁保持占用；请查看任务管理器与日志。";
            AppendLog($"{Message} {error.Message}");
            return;
        }
        Status = "failed";
        Message = message + "请保留 journal、数据库保护备份和程序快照后按回退命令恢复。";
        ExitCode = 1;
        Finished = true;
        AppendLog(Message);
    }

    private void CaptureDescendants()
    {
        if (process is null || process.HasExited) return;
        foreach (var processId in ProcessTree.Descendants(process.Id)) descendantProcessIds.Add(processId);
    }

    private void ReadProgress()
    {
        ReadRunnerDecision();
        try
        {
            var info = new FileInfo(progressPath);
            if (!info.Exists || info.Length > 16384)
            {
                IsProgressStale = SecondsSinceLastEvent > 3;
                return;
            }
            var progress = JsonSerializer.Deserialize<ProgressEvent>(File.ReadAllText(progressPath), ProgressJson);
            if (progress is null) { IsProgressStale = SecondsSinceLastEvent > 3; return; }
            lastEventUtc = info.LastWriteTimeUtc;
            Stage = progress.Stage ?? Stage;
            Item = progress.Item ?? Item;
            Status = progress.Status ?? Status;
            Message = progress.Message ?? Message;
            BytesCurrent = progress.BytesCurrent;
            BytesTotal = progress.BytesTotal;
            Current = progress.Current;
            Total = progress.Total ?? 0;
            FilesCurrent = progress.FilesCurrent;
            FilesTotal = progress.FilesTotal;
            HealthAttempt = progress.HealthAttempt;
            HealthRemainingSeconds = progress.HealthRemainingSeconds;
            LastResponse = progress.LastResponse ?? LastResponse;
            StageElapsedSeconds = progress.ElapsedSeconds;
            StageTimeoutSeconds = progress.TimeoutSeconds;
            var state = $"{Stage}|{Item}|{Status}|{Message}";
            if (state != lastLoggedState || logThrottle.Elapsed.TotalSeconds >= 3)
            {
                AppendLog($"{Stage} | {Item} | {Status} | {Message}");
                lastLoggedState = state;
                logThrottle.Restart();
            }
        }
        catch (IOException) { }
        catch (JsonException) { }
        IsProgressStale = lastEventUtc == default || DateTime.UtcNow - lastEventUtc > TimeSpan.FromSeconds(3);
    }

    private void ReadRunnerDecision()
    {
        if (invocation.Silent || !File.Exists(decisionPath)) return;
        try
        {
            using var decision = JsonDocument.Parse(File.ReadAllText(decisionPath));
            AwaitingDecision = decision.RootElement.TryGetProperty("awaitingDecision", out var awaiting) && awaiting.GetBoolean();
            CanRetry = AwaitingDecision && decision.RootElement.TryGetProperty("retryAllowed", out var retryAllowed) && retryAllowed.GetBoolean();
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidOperationException)
        {
            AwaitingDecision = false;
            CanRetry = false;
        }
    }

    public int RunHeadless()
    {
        Start();
        while (!Finished) { Refresh(); if (!Finished) Thread.Sleep(500); }
        return ExitCode;
    }

    public bool RetryCurrentStep()
    {
        if (!CanRetry) return false;
        try { SendDecision("retry"); }
        catch (IOException error)
        {
            Message = $"无法发送当前步骤重试请求：{error.Message}";
            AppendLog(Message);
            return false;
        }
        AwaitingDecision = false;
        CanRetry = false;
        Status = "running";
        Message = "正在重试当前失败步骤";
        lastEventUtc = DateTime.UtcNow;
        StageElapsedSeconds = 0;
        StageTimeoutSeconds = 0;
        BytesCurrent = 0;
        BytesTotal = 0;
        Current = 0;
        Total = 0;
        FilesCurrent = 0;
        FilesTotal = 0;
        HealthAttempt = 0;
        HealthRemainingSeconds = 0;
        LastResponse = "尚未收到健康检查响应";
        return true;
    }

    public void ExitAfterFailure()
    {
        if (!AwaitingDecision) return;
        try { SendDecision("exit"); }
        catch (IOException error)
        {
            Message = $"无法发送结束请求：{error.Message}";
            AppendLog(Message);
            return;
        }
        AwaitingDecision = false;
        CanRetry = false;
        Message = "正在结束维护步骤";
    }

    private void SendDecision(string decision)
    {
        var temporary = controlPath + ".tmp";
        File.WriteAllText(temporary, decision, new System.Text.UTF8Encoding(false));
        File.Move(temporary, controlPath, true);
        foreach (var path in new[] { decisionPath, progressPath })
            try { File.Delete(path); } catch (IOException) { }
    }

    public void FailStart(Exception error)
    {
        Status = "failed";
        Message = error.Message;
        ExitCode = 1;
        Finished = true;
        AppendLog($"维护宿主启动失败：{error.Message}");
    }

    private void AppendLog(string message)
    {
        try
        {
            var directory = Path.Combine(invocation.DataRoot, "logs");
            Directory.CreateDirectory(directory);
            File.AppendAllText(Path.Combine(directory, "maintenance.log"),
                $"{DateTimeOffset.Now:O} {message}{Environment.NewLine}", new System.Text.UTF8Encoding(false));
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private void ReleaseMutex()
    {
        if (!ownsMutex || maintenanceMutex is null) return;
        try { maintenanceMutex.ReleaseMutex(); } catch (ApplicationException) { }
        ownsMutex = false;
    }

    public void Dispose()
    {
        if (process is not null) { process.Dispose(); process = null; }
        ReleaseMutex();
        maintenanceMutex?.Dispose();
        foreach (var path in new[] { progressPath, progressPath + ".tmp", controlPath, controlPath + ".tmp", decisionPath, decisionPath + ".tmp" })
            try { File.Delete(path); } catch (IOException) { }
    }
}

internal sealed class ProgressEvent
{
    public string? Stage { get; set; }
    public string? Item { get; set; }
    public string? Status { get; set; }
    public string? Message { get; set; }
    public long BytesCurrent { get; set; }
    public long BytesTotal { get; set; }
    public int Current { get; set; }
    public int? Total { get; set; }
    public int FilesCurrent { get; set; }
    public int FilesTotal { get; set; }
    public int ElapsedSeconds { get; set; }
    public int TimeoutSeconds { get; set; }
    public int HealthAttempt { get; set; }
    public int HealthRemainingSeconds { get; set; }
    public string? LastResponse { get; set; }
}
