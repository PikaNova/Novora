using System.Diagnostics;
using System.Text.Json;
using Novora.Update;

namespace Novora.Updater;

public sealed class WindowsPlatform(string root, string data, IProgress<UpdateProgress> progress) : IUpdatePlatform
{
    public bool ServiceWasRunning { get; private set; } = true;
    private static async Task<string> RunAsync(string executable, IEnumerable<string> arguments, TimeSpan timeout, Dictionary<string, string>? environment = null, string? input = null)
    {
        using var process = new Process { StartInfo = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = input is not null } };
        foreach (var argument in arguments) process.StartInfo.ArgumentList.Add(argument);
        if (environment is not null) foreach (var pair in environment) process.StartInfo.Environment[pair.Key] = pair.Value;
        process.Start();
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        using var deadline = new CancellationTokenSource(timeout);
        try
        {
            if (input is not null) { await process.StandardInput.WriteAsync(input); process.StandardInput.Close(); }
            await process.WaitForExitAsync(deadline.Token);
            var result = await output;
            await error;
            if (process.ExitCode != 0) throw new InvalidOperationException($"{Path.GetFileName(executable)} 执行失败（{process.ExitCode}），请检查服务或数据库日志。");
            return result;
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(true); } catch (InvalidOperationException) { }
            throw new TimeoutException($"{Path.GetFileName(executable)} 执行超时。");
        }
    }
    private static Task<string> PowerShell(string command) => RunAsync("powershell.exe", new[] { "-NoProfile", "-NonInteractive", "-EncodedCommand",
        Convert.ToBase64String(System.Text.Encoding.Unicode.GetBytes("$ErrorActionPreference='Stop'; " + command)) }, TimeSpan.FromSeconds(100));

    private (Uri Uri, Dictionary<string, string> Environment) Database()
    {
        var line = File.ReadLines(Path.Combine(data, "config", ".env")).First(x => x.StartsWith("DATABASE_URL="));
        var uri = new Uri(line["DATABASE_URL=".Length..].Trim().Trim('"', '\''));
        if (uri.Host is not ("localhost" or "127.0.0.1") || uri.Port <= 0 || uri.Port == 5432 || uri.AbsolutePath != "/novora" || uri.UserInfo.Split(':')[0] != "novora")
            throw new InvalidDataException("更新仅适用于 Novora 安装器管理的独立数据库。");
        var password = File.ReadAllText(Path.Combine(data, "config", ".db-password")).Trim();
        if (password.Length == 0) throw new InvalidDataException("数据库凭据为空。");
        return (uri, new() { ["PGPASSWORD"] = password, ["PGCONNECT_TIMEOUT"] = "5" });
    }

    public static void ValidateDatabaseIdentity(string output, int expectedPort, string expectedDataDirectory)
    {
        var fields = output.Trim().Split('|', 3);
        var expectedPath = Path.GetFullPath(expectedDataDirectory).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (fields.Length != 3 || fields[0] != "novora" || fields[1] != expectedPort.ToString())
            throw new InvalidDataException("实际连接的数据库角色或端口与 Novora 注册信息不一致，未执行更新。");
        string actualPath;
        try { actualPath = Path.GetFullPath(fields[2]).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar); }
        catch (Exception error) when (error is ArgumentException or NotSupportedException or PathTooLongException)
        { throw new InvalidDataException("实际数据库数据目录无效，未执行更新。", error); }
        if (!actualPath.Equals(expectedPath, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
            throw new InvalidDataException("实际连接的数据库数据目录与 Novora 注册信息不一致，未执行更新。");
    }

    private static int ReadApplicationPort(string data)
    {
        var line = File.ReadLines(Path.Combine(data, "config", ".env")).FirstOrDefault(x => x.StartsWith("PORT="));
        if (line is null) return 3000;
        if (!int.TryParse(line[5..].Trim().Trim('"', '\''), out var port) || port is < 1 or > 65535)
            throw new InvalidDataException("Novora 服务端口配置无效。");
        return port;
    }

    private async Task ValidateDatabaseIdentityAsync((Uri Uri, Dictionary<string, string> Environment) database)
    {
        var output = await RunAsync(Path.Combine(root, "postgres", "bin", "psql.exe"),
            new[] { "-X", "-w", "-h", "127.0.0.1", "-p", database.Uri.Port.ToString(), "-U", "novora", "-d", "novora", "-tA", "-c",
                "SELECT current_user || '|' || inet_server_port() || '|' || current_setting('data_directory')" },
            TimeSpan.FromSeconds(15), database.Environment);
        ValidateDatabaseIdentity(output, database.Uri.Port, Path.Combine(data, "postgres-data"));
    }

    public async Task PreflightAsync()
    {
        if (!Environment.Is64BitProcess) throw new InvalidOperationException("更新程序需要 Windows x64。");
        var database = Database();
        var environment = EnvironmentPreflight.Scan(root, data, OperationProfile.FullUpdate, ReadApplicationPort(data), database.Uri.Port);
        if (environment.Findings.Any(finding => finding.Severity is EnvironmentSeverity.Blocking or EnvironmentSeverity.Recoverable))
            throw new InvalidOperationException("更新环境预检未通过：" + environment.Summary);
        await ValidateDatabaseIdentityAsync(database);
        var serviceState = await PowerShell("$s=Get-Service Novora; if ($s.Status -notin @('Running','Stopped')) { throw 'Novora 服务正在切换状态，请稍后重试。' }; $s.Status.ToString()");
        ServiceWasRunning = serviceState.Trim() == "Running";
        await PowerShell("if ((Get-Service NovoraPostgreSQL).Status -ne 'Running') { throw '请先启动 Novora PostgreSQL 服务。' }");
        var node = await RunAsync(Path.Combine(root, "runtime", "node.exe"), new[] { "--version" }, TimeSpan.FromSeconds(10));
        if (!node.Trim().StartsWith("v24.", StringComparison.Ordinal)) throw new InvalidOperationException("需要 Node.js 24，请使用完整安装包升级。");
        if (new DriveInfo(Path.GetPathRoot(root)!).AvailableFreeSpace < 5L * 1024 * 1024 * 1024) throw new IOException("应用磁盘至少需要 5 GB 可用空间。");
        if (ServiceWasRunning && !await HealthyAsync(UpdateEngine.ReadActive(root).Version)) throw new InvalidOperationException("当前版本健康检查未通过，请先修复服务。");
    }
    public async Task BackupAsync()
    {
        var database = Database();
        await ValidateDatabaseIdentityAsync(database);
        var directory = Path.Combine(data, "backups");
        Directory.CreateDirectory(directory);
        if (new DriveInfo(Path.GetPathRoot(data)!).AvailableFreeSpace < 1024L * 1024 * 1024) throw new IOException("备份磁盘至少需要 1 GB 可用空间。");
        var path = Path.Combine(directory, $"novora-before-update-{DateTime.Now:yyyyMMdd-HHmmss}-{Guid.NewGuid():N}.dump");
        var partial = path + ".partial";
        try
        {
            await RunAsync(Path.Combine(root, "postgres", "bin", "pg_dump.exe"), new[] { "-w", "-h", "127.0.0.1", "-p", database.Uri.Port.ToString(), "-U", "novora", "-d", "novora", "-Fc", "--no-owner", "--no-privileges", "-f", partial }, TimeSpan.FromHours(2), database.Environment);
            await RunAsync(Path.Combine(root, "postgres", "bin", "pg_restore.exe"), new[] { "--list", partial }, TimeSpan.FromMinutes(5));
            File.Move(partial, path);
        }
        finally { if (File.Exists(partial)) File.Delete(partial); }
    }
    public async Task StopAsync()
    {
        await ValidateDatabaseIdentityAsync(Database());
        await PowerShell("Stop-Service Novora -Force; (Get-Service Novora).WaitForStatus('Stopped',[TimeSpan]::FromSeconds(45))");
    }
    public async Task StartAsync() => await PowerShell("Start-Service Novora; (Get-Service Novora).WaitForStatus('Running',[TimeSpan]::FromSeconds(45))");
    public async Task MigrateAsync(string directory, ReleaseManifest manifest)
    {
        if (manifest.Migrations is not { Length: > 0 }) return;
        var migrationFiles = new List<string>();
        foreach (var relative in manifest.Migrations)
        {
            var path = Path.GetFullPath(Path.Combine(directory, relative.Replace('/', Path.DirectorySeparatorChar)));
            if (!path.StartsWith(Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || !File.Exists(path))
                throw new InvalidDataException("缺少签名清单指定的迁移文件。");
            var contents = File.ReadAllText(path);
            UpdatePackage.ValidateMigrationSql(contents);
            migrationFiles.Add(contents);
        }
        var database = Database();
        await ValidateDatabaseIdentityAsync(database);
        await RunAsync(Path.Combine(root, "postgres", "bin", "psql.exe"), new[] { "-X", "-w", "-h", "127.0.0.1", "-p", database.Uri.Port.ToString(), "-U", "novora", "-d", "novora", "-v", "ON_ERROR_STOP=1", "-c", "CREATE TABLE IF NOT EXISTS public.novora_windows_updates (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())" }, TimeSpan.FromSeconds(30), database.Environment);
        var alreadyApplied = await RunAsync(Path.Combine(root, "postgres", "bin", "psql.exe"), new[] { "-X", "-w", "-h", "127.0.0.1", "-p", database.Uri.Port.ToString(), "-U", "novora", "-d", "novora", "-tA", "-c", $"SELECT EXISTS(SELECT 1 FROM public.novora_windows_updates WHERE version='{manifest.Version}')" }, TimeSpan.FromSeconds(15), database.Environment);
        if (alreadyApplied.Trim() == "t") return;
        var sql = new System.Text.StringBuilder();
        foreach (var migration in migrationFiles) sql.AppendLine(migration);
        sql.AppendLine($"INSERT INTO public.novora_windows_updates(version) VALUES ('{manifest.Version}') ON CONFLICT DO NOTHING;");
        await RunAsync(Path.Combine(root, "postgres", "bin", "psql.exe"), new[] { "-X", "-w", "-h", "127.0.0.1", "-p", database.Uri.Port.ToString(), "-U", "novora", "-d", "novora", "--single-transaction", "-v", "ON_ERROR_STOP=1", "-f", "-" }, TimeSpan.FromMinutes(10), database.Environment, sql.ToString());
    }
    public async Task<bool> HealthyAsync(string expectedVersion)
    {
        var portLine = File.ReadLines(Path.Combine(data, "config", ".env")).FirstOrDefault(x => x.StartsWith("PORT="));
        var port = portLine is not null && int.TryParse(portLine[5..].Trim().Trim('"', '\''), out var value) ? value : 3000;
        using var http = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(3) };
        var watch = Stopwatch.StartNew();
        do
        {
            progress.Report(new($"等待 {expectedVersion} 健康检查 · 已等待 {(int)watch.Elapsed.TotalSeconds} 秒 / 90 秒"));
            try
            {
                using var response = await http.GetAsync($"http://127.0.0.1:{port}/api/health", HttpCompletionOption.ResponseHeadersRead);
                if (response.IsSuccessStatusCode)
                {
                    using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                    await using var stream = await response.Content.ReadAsStreamAsync(deadline.Token);
                    var buffer = new byte[16385];
                    var count = await stream.ReadAtLeastAsync(buffer, buffer.Length, false, deadline.Token);
                    if (count < buffer.Length)
                    {
                        using var json = JsonDocument.Parse(buffer.AsMemory(0, count));
                        if (json.RootElement.GetProperty("ok").GetBoolean() && json.RootElement.GetProperty("version").GetString() == expectedVersion) return true;
                    }
                }
            }
            catch (Exception e) when (e is HttpRequestException or OperationCanceledException or JsonException or KeyNotFoundException or IOException) { }
            await Task.Delay(500);
        } while (watch.Elapsed < TimeSpan.FromSeconds(90));
        return false;
    }
}
