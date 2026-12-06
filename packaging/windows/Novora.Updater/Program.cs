using System.Diagnostics;
using System.Security.Principal;
using System.Text.Json;
using Novora.Update;
using Novora.Updater;

var root = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, ".."));
var data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "Novora");
if (args.Length > 0 && args[0].Equals("--client-ui", StringComparison.OrdinalIgnoreCase))
    return ClientUpdateWindow.Run(root, args[1..]);

using var mutex = new Mutex(false, @"Global\Novora.DatabaseMaintenance");
var owned = false;
UpdateTelemetry? telemetry = null;
try
{
    if (!new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator)) throw new UnauthorizedAccessException("更新需要管理员权限。");
    try { owned = mutex.WaitOne(0); } catch (AbandonedMutexException) { owned = true; }
    if (!owned) throw new BusyUpdateException("另一个更新、备份或恢复操作正在执行。");
    var progress = new FileProgress(Path.Combine(root, "updater", "progress.json"));
    // Mutex ownership is thread-affine. Keep acquire/release on this entry thread.
    var invocation = UpdateInvocation.Parse(args);
    var trust = JsonSerializer.Deserialize<UpdateTrust>(File.ReadAllText(Path.Combine(root, "updater", "trust.json")), UpdatePackage.Json)
        ?? throw new InvalidDataException("缺少可信发布配置。");
    // Never inherit another UAC account's consent or installation identifier.
    if (invocation.InstallationId is not null)
        telemetry = new UpdateTelemetry(trust, optedInInstallationId: invocation.InstallationId,
            stateDirectory: Path.Combine(root, "updater", "telemetry", invocation.InstallationId));
    if (invocation.RecoverClient)
        new ClientUpdateEngine(root, progress).RecoverAsync(invocation.ParentProcessId, CancellationToken.None).GetAwaiter().GetResult();
    else if (invocation.Client)
        new ClientUpdateEngine(root, progress).ApplyAsync(invocation.Directory!, trust, invocation.RestartLauncher, invocation.RestartTray, invocation.ParentProcessId, CancellationToken.None).GetAwaiter().GetResult();
    else if (invocation.Recover)
        new UpdateEngine(root, new WindowsPlatform(root, data, progress), progress, telemetry).RecoverAsync().GetAwaiter().GetResult();
    else
        new UpdateEngine(root, new WindowsPlatform(root, data, progress), progress, telemetry)
            .InstallAsync(invocation.Directory!, trust, CancellationToken.None, invocation.AttemptId, invocation.Source).GetAwaiter().GetResult();
    return 0;
}
catch (Exception error)
{
    Directory.CreateDirectory(Path.Combine(root, "updater"));
    // Do not persist SQL output, connection strings, or native command lines.
    UpdatePackage.WriteAtomic(Path.Combine(root, "updater", "result.json"), new { ok = false, exitCode = ExitCode(error), error = error.Message, time = DateTimeOffset.Now });
    Console.Error.WriteLine(error.Message);
    return ExitCode(error);
}
finally
{
    if (owned) mutex.ReleaseMutex();
    telemetry?.FlushAsync().GetAwaiter().GetResult();
    telemetry?.Dispose();
}

static int ExitCode(Exception error) => error switch
{
    BusyUpdateException => 3,
    UnauthorizedAccessException => 1,
    InvalidDataException or ArgumentException => 64,
    RepairRequiredException or ClientUpdateRecoveryException => 2,
    _ => 1
};

sealed class BusyUpdateException(string message) : InvalidOperationException(message);
sealed class RepairRequiredException(string message) : InvalidOperationException(message);

sealed class FileProgress(string path) : IProgress<UpdateProgress>
{
    private readonly Stopwatch throttle = Stopwatch.StartNew();
    private string item = "";
    public void Report(UpdateProgress value)
    {
        if (item == value.Item && throttle.ElapsedMilliseconds < 250 && value.Current != value.Total) return;
        item = value.Item; throttle.Restart();
        try { UpdatePackage.WriteAtomic(path, value); }
        catch (IOException) { /* Progress display must not interrupt a transaction or rollback. */ }
    }
}

