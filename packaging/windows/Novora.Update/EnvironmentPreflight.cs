using System.Diagnostics;
using System.Net.NetworkInformation;
using System.Security;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Runtime.Versioning;
using Microsoft.Win32;

namespace Novora.Update;

public enum OperationProfile { FullInstall, FullUpdate, ClientUpdate }
public enum EnvironmentSeverity { Blocking, Recoverable, Warning, Info }
public sealed record EnvironmentFinding(string Code, EnvironmentSeverity Severity, string Message, string? Path = null);
public sealed record EnvironmentPreflightResult(OperationProfile Operation, IReadOnlyList<EnvironmentFinding> Findings)
{
    public bool HasBlockingFindings => Findings.Any(x => x.Severity == EnvironmentSeverity.Blocking);
    public string Summary => Findings.Count == 0 ? "未发现已知环境残留。" : string.Join("；", Findings.Select(x => x.Message));
}

public static class EnvironmentPreflight
{
    private const string PgMajor = "16";
    private static readonly string[] ProcessNames = ["NovoraServiceHost", "node", "postgres", "pg_ctl"];

    public static EnvironmentPreflightResult Scan(string installRoot, string dataRoot, OperationProfile operation, int applicationPort = 3000, int postgresPort = 55432)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(installRoot); ArgumentException.ThrowIfNullOrWhiteSpace(dataRoot);
        if (applicationPort is < 1 or > 65535) throw new ArgumentOutOfRangeException(nameof(applicationPort));
        if (postgresPort is < 1 or > 65535) throw new ArgumentOutOfRangeException(nameof(postgresPort));
        var root = Path.GetFullPath(installRoot); var data = Path.GetFullPath(dataRoot); var findings = new List<EnvironmentFinding>();
        Root(root, "install-root-present", "安装目录", findings);
        OwnedResidue(root, data, findings);
        if (operation == OperationProfile.ClientUpdate) ClientState(root, findings);
        else State(root, findings);
        if (operation != OperationProfile.ClientUpdate)
        {
            Root(data, "data-root-present", "数据目录", findings);
            Marker(data, findings); PgVersion(data, operation, findings);
        }
        if (!OperatingSystem.IsWindows()) return new(operation, findings);
        if (operation == OperationProfile.ClientUpdate) Processes(root, findings, false);
        else
        {
            Services(root, data, findings); ExternalServiceHints(findings); ExternalInstalledRuntimeHints(root, findings); Processes(root, findings, true);
            ExternalRuntimeHints(root, findings);
            Port(applicationPort, "application-port", root, findings);
            Port(postgresPort, "postgres-port", root, findings);
        }
        return new(operation, findings);
    }

    private static void Root(string path, string code, string label, List<EnvironmentFinding> f)
    {
        if (!Directory.Exists(path)) return;
        var known = label == "安装目录"
            ? new[] { "package.json", "active-version.json", "NovoraServiceHost.exe", "runtime/node.exe" }.Any(x => File.Exists(Join(path, x))) || Directory.Exists(Join(path, ".novora-staging"))
            : new[] { "config", "postgres-data", "backups", "logs" }.Any(x => Directory.Exists(Join(path, x)));
        if (!known)
        {
            try { if (!Directory.EnumerateFileSystemEntries(path, "*", SearchOption.TopDirectoryOnly).Any()) known = true; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Add(f, code + "-unreadable", EnvironmentSeverity.Warning, $"无法读取{label}内容；不会清理。", path); return; }
        }
        Add(f, code, known ? EnvironmentSeverity.Info : EnvironmentSeverity.Recoverable,
            known ? $"发现已有 Novora {label}，预检不会修改其中内容。" : $"发现未识别的 {label} 残留，需人工确认归属。", path);
    }

    private static void State(string root, List<EnvironmentFinding> f)
    {
        var path = Join(root, "updater/state.json"); if (!File.Exists(path)) return;
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(path));
            var phase = doc.RootElement.TryGetProperty("Phase", out var p) ? p.GetString() : doc.RootElement.TryGetProperty("phase", out p) ? p.GetString() : null;
            if (phase is null) Add(f, "updater-state-invalid", EnvironmentSeverity.Recoverable, "更新状态缺少阶段信息，需检查后继续。", path);
            else if (UpdateEngine.NeedsRecovery(phase)) Add(f, "updater-recovery-required", EnvironmentSeverity.Blocking, "存在未完成的更新状态，需先恢复上一可用版本。", path);
            else if (phase is not ("succeeded" or "failed" or "rolled-back" or "preparing" or "backing-up")) Add(f, "updater-state-unknown", EnvironmentSeverity.Warning, "更新状态包含未知阶段，请核对记录。", path);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { Add(f, "updater-state-unreadable", EnvironmentSeverity.Recoverable, "更新状态无法读取或格式无效。", path); }
    }

    private static void ClientState(string root, List<EnvironmentFinding> f)
    {
        var path = Join(root, "updater/client-state.json"); if (!File.Exists(path)) return;
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(path));
            var phase = doc.RootElement.TryGetProperty("Phase", out var p) ? p.GetString() : doc.RootElement.TryGetProperty("phase", out p) ? p.GetString() : null;
            if (phase is null) Add(f, "client-update-state-invalid", EnvironmentSeverity.Blocking, "客户端更新状态缺少阶段信息，需先恢复。", path);
            else if (phase is "switching" or "verifying" or "rolling-back" or "repair-required")
                Add(f, "client-update-recovery-required", EnvironmentSeverity.Blocking, "存在未完成的客户端更新恢复状态，需先恢复客户端。", path);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException)
        { Add(f, "client-update-state-unreadable", EnvironmentSeverity.Blocking, "客户端更新状态无法读取或格式无效。", path); }
    }

    private static void OwnedResidue(string root, string data, List<EnvironmentFinding> f)
    {
        foreach (var knownPath in new[]
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Novora"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "Novora"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Novora")
        }.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (SamePath(knownPath, root) || SamePath(knownPath, data) || !Directory.Exists(knownPath)) continue;
            if (HasNovoraResidue(knownPath))
                Add(f, "novora-known-root", EnvironmentSeverity.Recoverable, "发现默认位置上的旧 Novora 文件，需先核对服务和数据归属；不会直接删除。", knownPath);
        }

        var staging = Join(root, ".novora-staging");
        if (Directory.Exists(staging))
            foreach (var entry in Directory.EnumerateDirectories(staging, "*", SearchOption.TopDirectoryOnly))
                Add(f, "novora-staging-residue", EnvironmentSeverity.Warning, "发现 Novora 暂存目录，后续安装步骤会按目标版本单独处理。", entry);

        var recovery = Join(data, "install-recovery");
        if (Directory.Exists(recovery))
            Add(f, "novora-install-snapshot-residue", EnvironmentSeverity.Recoverable, "发现安装回退快照，需先完成或回退上次维护事务。", recovery);

        var backupDirectory = Join(data, "backups");
        if (Directory.Exists(backupDirectory))
        {
            IEnumerable<string> partialBackups;
            try { partialBackups = Directory.EnumerateFiles(backupDirectory, "*.partial", SearchOption.TopDirectoryOnly).ToArray(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { partialBackups = []; }
            foreach (var partial in partialBackups)
                Add(f, "novora-partial-backup", EnvironmentSeverity.Recoverable, "发现未完成的数据库保护备份，需先检查日志和备份目录。", partial);
        }

        var updater = Join(root, "updater");
        foreach (var pattern in new[] { "client-staging-*", "client-backup-*" })
        {
            IEnumerable<string> directories;
            try { directories = Directory.Exists(updater) ? Directory.EnumerateDirectories(updater, pattern, SearchOption.TopDirectoryOnly).ToArray() : []; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { directories = []; }
            foreach (var directory in directories)
                Add(f, "novora-client-residue", EnvironmentSeverity.Recoverable, "发现客户端更新暂存或回退目录，需先检查客户端更新状态。", directory);
        }

        var versions = Join(root, "versions");
        if (Directory.Exists(versions))
        {
            IEnumerable<string> stagedVersions;
            try { stagedVersions = Directory.EnumerateDirectories(versions, "*.staging-*", SearchOption.TopDirectoryOnly).ToArray(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { stagedVersions = []; }
            foreach (var directory in stagedVersions)
                Add(f, "novora-version-residue", EnvironmentSeverity.Recoverable, "发现未完成的服务端版本暂存目录，需先检查更新状态。", directory);
        }

        foreach (var parent in new[] { Path.GetDirectoryName(root), Path.GetDirectoryName(data) }.Where(x => !string.IsNullOrWhiteSpace(x)).Distinct(StringComparer.OrdinalIgnoreCase))
        {
            IEnumerable<string> candidates;
            try { candidates = Directory.EnumerateDirectories(parent!, "Novora*", SearchOption.TopDirectoryOnly).ToArray(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { continue; }
            foreach (var candidate in candidates)
            {
                if (SamePath(candidate, root) || SamePath(candidate, data)) continue;
                if (HasNovoraResidue(candidate))
                    Add(f, "novora-old-root", EnvironmentSeverity.Recoverable, "发现旧 Novora 安装目录，需通过维护恢复或清理，不会直接删除。", candidate);
            }
        }
    }

    // Generic Node/PostgreSQL files are not ownership evidence outside the selected roots.
    private static bool HasNovoraResidue(string path) =>
        File.Exists(Join(path, "NovoraServiceHost.exe")) ||
        File.Exists(Join(path, "NovoraLauncher.exe")) ||
        File.Exists(Join(path, "config/windows-initialized.json")) ||
        File.Exists(Join(path, "config/windows-install-recovery.json"));

    private static void ExternalRuntimeHints(string root, List<EnvironmentFinding> f)
    {
        var programRoots = new[]
        {
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)
        }.Where(path => !string.IsNullOrWhiteSpace(path)).Distinct(StringComparer.OrdinalIgnoreCase);
        foreach (var parent in programRoots)
        {
            var nodePaths = new[] { Join(parent, "nodejs/node.exe"), Join(parent, "Programs/nodejs/node.exe") };
            foreach (var node in nodePaths.Where(File.Exists))
                if (!node.StartsWith(Path.GetFullPath(root).TrimEnd('\\', '/') + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                    Add(f, "external-runtime-directory", EnvironmentSeverity.Warning, "发现已知位置的外部 Node.js；仅记录，不会修改。", node);
            var postgresRoot = Join(parent, "PostgreSQL");
            if (!Directory.Exists(postgresRoot)) continue;
            IEnumerable<string> versions;
            try { versions = Directory.EnumerateDirectories(postgresRoot, "*", SearchOption.TopDirectoryOnly).ToArray(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { continue; }
            foreach (var version in versions)
            {
                var postgres = Join(version, "bin/postgres.exe");
                if (File.Exists(postgres)) Add(f, "external-runtime-directory", EnvironmentSeverity.Warning, "发现已知位置的外部 PostgreSQL；仅记录，不会修改。", postgres);
            }
        }

        foreach (var (command, label) in new[] { ("node.exe", "Node.js"), ("postgres.exe", "PostgreSQL"), ("psql.exe", "PostgreSQL 客户端") })
        {
            var result = Tool("where.exe", [command]);
            if (result is null || result.Value.ExitCode != 0) continue;
            foreach (var path in result.Value.Output.Split([Environment.NewLine, "\n"], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Distinct(StringComparer.OrdinalIgnoreCase))
            {
                if (SamePath(path, Join(root, "runtime/node.exe")) || path.StartsWith(Path.GetFullPath(root).TrimEnd('\\', '/') + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) continue;
                Add(f, "external-runtime-discovered", EnvironmentSeverity.Warning, $"发现外部 {label}，仅记录，不会修改。", path);
            }
        }
    }

    [SupportedOSPlatform("windows")]
    private static void ExternalServiceHints(List<EnvironmentFinding> f)
    {
        try
        {
            using var services = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services");
            if (services is null) return;
            foreach (var name in services.GetSubKeyNames())
            {
                if (name.Equals("Novora", StringComparison.OrdinalIgnoreCase) || name.Equals("NovoraPostgreSQL", StringComparison.OrdinalIgnoreCase)) continue;
                using var service = services.OpenSubKey(name);
                var image = service?.GetValue("ImagePath") as string;
                if (string.IsNullOrWhiteSpace(image) || !Regex.IsMatch(image, @"(?i)(postgres(?:ql)?\.exe|pg_ctl\.exe|node\.exe)")) continue;
                Add(f, "external-runtime-service", EnvironmentSeverity.Warning, $"发现外部服务 {name} 使用 PostgreSQL/Node；仅记录，不会修改。", image);
            }
        }
        catch (Exception e) when (e is SecurityException or IOException or UnauthorizedAccessException)
        { Add(f, "external-service-scan-unavailable", EnvironmentSeverity.Warning, "无法读取全部 Windows 服务注册信息；不会修改服务。", null); }
    }

    [SupportedOSPlatform("windows")]
    private static void ExternalInstalledRuntimeHints(string root, List<EnvironmentFinding> f)
    {
        foreach (var hive in new[] { RegistryHive.LocalMachine, RegistryHive.CurrentUser })
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        {
            try
            {
                using var baseKey = RegistryKey.OpenBaseKey(hive, view);
                using var uninstall = baseKey.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall");
                if (uninstall is null) continue;
                foreach (var name in uninstall.GetSubKeyNames())
                {
                    using var app = uninstall.OpenSubKey(name);
                    var display = app?.GetValue("DisplayName") as string;
                    if (string.IsNullOrWhiteSpace(display) || !Regex.IsMatch(display, @"(?i)\b(Node\.js|PostgreSQL)\b")) continue;
                    var location = app?.GetValue("InstallLocation") as string;
                    try { if (!string.IsNullOrWhiteSpace(location) && Path.GetFullPath(location).StartsWith(Path.GetFullPath(root).TrimEnd('\\', '/') + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) continue; }
                    catch (Exception e) when (e is ArgumentException or NotSupportedException or PathTooLongException) { }
                    Add(f, "external-runtime-installed", EnvironmentSeverity.Warning, $"发现独立安装的 {display}；仅记录，不会卸载或改动。", location);
                }
            }
            catch (Exception e) when (e is SecurityException or IOException or UnauthorizedAccessException)
            { Add(f, "external-runtime-registry-unavailable", EnvironmentSeverity.Warning, "无法读取部分运行时卸载注册信息；不会卸载或改动外部组件。", null); }
        }
    }

    private static void Marker(string data, List<EnvironmentFinding> f)
    { var path = Join(data, "config/windows-install-recovery.json"); if (File.Exists(path)) Add(f, "install-recovery-required", EnvironmentSeverity.Blocking, "发现未完成安装恢复标记，需先运行恢复流程。", path); }

    private static void PgVersion(string data, OperationProfile operation, List<EnvironmentFinding> f)
    {
        var path = Join(data, "postgres-data/PG_VERSION"); if (!File.Exists(path)) return;
        try
        {
            var major = File.ReadAllText(path).Trim().Split('.')[0];
            Add(f, "postgres-major-mismatch", major != PgMajor && operation == OperationProfile.FullInstall ? EnvironmentSeverity.Blocking : major != PgMajor ? EnvironmentSeverity.Warning : EnvironmentSeverity.Info,
                major == PgMajor ? "发现 Novora PostgreSQL 数据目录。" : $"Novora PostgreSQL 主版本为 {major}，随包版本为 {PgMajor}，不能直接复用。", path);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Add(f, "postgres-version-unreadable", EnvironmentSeverity.Warning, "无法读取 PG_VERSION。", path); }
    }

    [SupportedOSPlatform("windows")]
    private static void Services(string root, string data, List<EnvironmentFinding> f)
    {
        Service("Novora", Join(root, "NovoraServiceHost.exe"), null, "NT AUTHORITY\\LocalService", f);
        Service("NovoraPostgreSQL", Join(root, "postgres/bin/pg_ctl.exe"), Join(data, "postgres-data"), "NT AUTHORITY\\NetworkService", f);
    }

    public static bool IsServiceRegistrationOwned(string imagePath, string? dataDirectory, string account,
        string expectedExecutable, string? expectedDataDirectory, string expectedAccount)
    {
        var executable = ParseExecutable(Environment.ExpandEnvironmentVariables(imagePath.Trim()));
        var dataMatches = expectedDataDirectory is null ||
            (dataDirectory is { } actualData && SamePath(actualData, expectedDataDirectory));
        return SamePath(executable, expectedExecutable) && dataMatches &&
            string.Equals(NormalizeAccount(account), NormalizeAccount(expectedAccount), StringComparison.OrdinalIgnoreCase);
    }

    [SupportedOSPlatform("windows")]
    private static void Service(string name, string expected, string? data, string expectedAccount, List<EnvironmentFinding> f)
    {
        try
        {
            using var service = Registry.LocalMachine.OpenSubKey($@"SYSTEM\CurrentControlSet\Services\{name}");
            if (service is null) return;
            var image = service.GetValue("ImagePath") as string;
            var account = service.GetValue("ObjectName") as string;
            if (string.IsNullOrWhiteSpace(image) || string.IsNullOrWhiteSpace(account))
            {
                Add(f, "service-registration-unreadable", EnvironmentSeverity.Warning, $"无法读取 {name} 服务注册信息；不会修改服务。");
                return;
            }

            var executable = ParseExecutable(Environment.ExpandEnvironmentVariables(image.Trim()));
            var actualData = ParseDataDirectory(image);
            var pathMatches = SamePath(executable, expected);
            var dataMatches = data is null || (actualData is not null && SamePath(actualData, data));
            var accountMatches = string.Equals(NormalizeAccount(account), NormalizeAccount(expectedAccount), StringComparison.OrdinalIgnoreCase);
            if (!pathMatches || !dataMatches)
                Add(f, "novora-service-ownership-conflict", EnvironmentSeverity.Blocking,
                    $"{name} 服务路径或 PostgreSQL 数据目录不属于当前 Novora 安装，拒绝据此操作。", executable);
            if (!accountMatches)
                Add(f, "novora-service-account-conflict", EnvironmentSeverity.Blocking,
                    $"{name} 服务账户与当前 Novora 约定不一致，拒绝据此操作。", name);
            if (pathMatches && dataMatches && accountMatches)
                Add(f, "novora-service-owned", EnvironmentSeverity.Info, $"{name} 服务指向当前 Novora 安装且账户正确。", executable);
        }
        catch (Exception e) when (e is SecurityException or IOException or UnauthorizedAccessException)
        { Add(f, "service-registration-unreadable", EnvironmentSeverity.Blocking, $"无法读取 {name} 服务注册信息；不会修改服务。", name); }
    }

    private static void Processes(string root, List<EnvironmentFinding> f, bool includePostgres)
    {
        var names = includePostgres ? ProcessNames : new[] { "NovoraLauncher", "NovoraTray", "NovoraUpdater" };
        var prefix = Path.GetFullPath(root).TrimEnd('\\', '/') + Path.DirectorySeparatorChar;
        Process[] processes;
        try { processes = Process.GetProcesses(); }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException)
        { Add(f, "process-scan-unavailable", EnvironmentSeverity.Warning, "无法读取全部运行进程；不会终止任何进程。", null); return; }
        foreach (var p in processes.Where(x => names.Contains(SafeName(x), StringComparer.OrdinalIgnoreCase)))
        {
            using (p) { string? path = null; try { path = p.MainModule?.FileName; } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException) { }
                var owned = false; try { owned = path is not null && Path.GetFullPath(path).StartsWith(prefix, StringComparison.OrdinalIgnoreCase); } catch (Exception e) when (e is ArgumentException or NotSupportedException or PathTooLongException) { }
                var processName = SafeName(p);
                var external = !owned && (processName is "node" or "postgres" or "pg_ctl");
                var oldNovora = !owned && processName.StartsWith("Novora", StringComparison.OrdinalIgnoreCase) && path is not null && Regex.IsMatch(path, @"(?i)\\Novora(?:[-_]|\\|$)");
                Add(f, owned ? "novora-process-running" : oldNovora ? "novora-process-residue" : external ? "external-database-or-node-process" : "process-path-unavailable",
                    owned ? EnvironmentSeverity.Info : oldNovora ? EnvironmentSeverity.Recoverable : EnvironmentSeverity.Warning,
                    owned ? $"发现当前安装目录中的 {processName} 进程。" : oldNovora ? $"发现旧 Novora 安装中的 {processName} 进程，需先退出或完成旧安装恢复。" : $"发现外部 {processName} 进程，仅记录，不会停止。", path);
            }
        }
    }

    public static bool IsProcessOwnedByInstall(string? processPath, string installRoot)
    {
        if (string.IsNullOrWhiteSpace(processPath)) return false;
        try
        {
            var path = Path.GetFullPath(processPath);
            var root = Path.GetFullPath(installRoot).TrimEnd('\\', '/') + Path.DirectorySeparatorChar;
            return path.StartsWith(root, StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception e) when (e is ArgumentException or NotSupportedException or PathTooLongException) { return false; }
    }

    private static void Port(int port, string code, string root, List<EnvironmentFinding> f)
    {
        try
        {
            var result = Tool("netstat.exe", ["-ano", "-p", "tcp"]);
            if (result is null || result.Value.ExitCode != 0)
            {
                Add(f, code + "-scan-unavailable", EnvironmentSeverity.Warning, $"无法确认端口 {port} 的监听归属；未修改网络配置。", null);
                return;
            }
            var listeners = Regex.Matches(result.Value.Output, @"(?im)^\s*TCP\s+(?<endpoint>\S+):(?<port>\d+)\s+\S+\s+LISTENING\s+(?<pid>\d+)\s*$")
                .Select(match => (Endpoint: match.Groups["endpoint"].Value + ":" + match.Groups["port"].Value, Port: int.Parse(match.Groups["port"].Value), Pid: int.Parse(match.Groups["pid"].Value)))
                .Where(listener => listener.Port == port)
                .Distinct()
                .ToArray();
            if (listeners.Length == 0) return;
            foreach (var listener in listeners)
            {
                var processPath = ProcessPath(listener.Pid);
                if (IsProcessOwnedByInstall(processPath, root))
                    Add(f, code + "-owned", EnvironmentSeverity.Info, $"端口 {port} 正由当前 Novora 监听。", processPath);
                else
                    Add(f, code + "-occupied", EnvironmentSeverity.Blocking, $"端口 {port} 已被外部进程监听；不会停止该进程。", processPath ?? listener.Endpoint);
            }
        }
        catch (Exception e) when (e is NetworkInformationException or InvalidOperationException or FormatException)
        { Add(f, code + "-scan-unavailable", EnvironmentSeverity.Warning, $"无法确认端口 {port} 是否被占用；未修改网络配置。", null); }
    }

    private static string? ProcessPath(int pid)
    {
        try { using var process = Process.GetProcessById(pid); return process.MainModule?.FileName; }
        catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException) { return null; }
    }

    private static string ParseExecutable(string image)
    {
        var match = Regex.Match(image, "^\\s*\"(?<quoted>[^\"]+)\"|^\\s*(?<bare>[^\\s]+)");
        return match.Groups["quoted"].Success ? match.Groups["quoted"].Value : match.Groups["bare"].Value;
    }

    private static string? ParseDataDirectory(string image)
    {
        var match = Regex.Match(image, "(?i)(?:^|\\s)-D\\s+(?:\"(?<quoted>[^\"]+)\"|(?<bare>[^\\s]+))");
        return match.Success ? (match.Groups["quoted"].Success ? match.Groups["quoted"].Value : match.Groups["bare"].Value) : null;
    }

    private static string NormalizeAccount(string account) => account.Trim().Replace('/', '\\').Replace("NT AUTHORITY\\NETWORK SERVICE", "NT AUTHORITY\\NetworkService", StringComparison.OrdinalIgnoreCase).Replace("NT AUTHORITY\\LOCAL SERVICE", "NT AUTHORITY\\LocalService", StringComparison.OrdinalIgnoreCase);

    private static string SafeName(Process p) { try { return p.ProcessName; } catch (InvalidOperationException) { return string.Empty; } }
    private static string Join(string root, string relative) => Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar));
    private static bool SamePath(string a, string b) { try { return string.Equals(Path.GetFullPath(a).TrimEnd('\\', '/'), Path.GetFullPath(b).TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase); } catch { return false; } }
    private static (int ExitCode, string Output)? Tool(string name, string[] args)
    {
        try { using var p = new Process { StartInfo = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, name)) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true } }; foreach (var a in args) p.StartInfo.ArgumentList.Add(a); if (!p.Start()) return null; var output = p.StandardOutput.ReadToEnd(); if (!p.WaitForExit(3000)) { p.Kill(true); return null; } return (p.ExitCode, output); }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or IOException or UnauthorizedAccessException) { return null; }
    }
    private static void Add(List<EnvironmentFinding> f, string code, EnvironmentSeverity severity, string message, string? path = null) => f.Add(new(code, severity, message, path));
}
