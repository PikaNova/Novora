using System.Diagnostics;

namespace Novora.Update;

public sealed record ClientUpdateResult(string Phase, string Detail);
public sealed class ClientUpdateRecoveryException(string message, Exception inner) : InvalidOperationException(message, inner);

public sealed class ClientUpdateEngine(string root, IProgress<UpdateProgress>? progress = null)
{
    public string StatePath => Path.Combine(root, "updater", "client-state.json");

    public async Task ApplyAsync(string source, UpdateTrust trust, string? restartLauncher, string? restartTray,
        int? waitingForProcessId, CancellationToken token)
    {
        var launcher = restartLauncher ?? Path.Combine(root, "NovoraLauncher.exe");
        var environment = EnvironmentPreflight.Scan(root, root, OperationProfile.ClientUpdate);
        if (environment.HasBlockingFindings) throw new InvalidOperationException("客户端更新环境预检未通过：" + environment.Summary);
        var current = UpdatePackage.ReadClientVersion(launcher);
        var manifestBytes = UpdatePackage.ReadBounded(Path.Combine(source, "release-manifest.json"), 64 * 1024);
        var signature = UpdatePackage.ReadBounded(Path.Combine(source, "release-manifest.sig"), 1024);
        var manifest = UpdatePackage.VerifyManifest(manifestBytes, signature, trust, current);
        if (!UpdatePackage.SupportsClientUpdate(manifest, current)) throw new InvalidDataException("此版本不是可用的客户端 payload。");
        var staging = Path.Combine(root, "updater", "client-staging-" + Guid.NewGuid().ToString("N"));
        var backup = Path.Combine(root, "updater", "client-backup-" + Guid.NewGuid().ToString("N"));
        var payload = Path.Combine(staging, "payload.zip");
        var extracted = Path.Combine(staging, "files");
        var files = new List<(string Relative, string Target, bool Existed)>();
        var preserveBackup = false;
        try
        {
            WriteState("preparing", manifest.Version, current, "准备客户端文件替换");
            progress?.Report(new("正在验证客户端更新包"));
            Directory.CreateDirectory(staging);
            File.Copy(Path.Combine(source, "payload.zip"), payload);
            await UpdatePackage.VerifyPayloadAsync(payload, manifest, token);
            UpdatePackage.ExtractPayload(payload, extracted, progress, token, UpdatePackage.ClientPayload);
            WriteState("verified", manifest.Version, current, "客户端签名与文件摘要验证通过");
            progress?.Report(new("正在等待控制中心和托盘退出"));
            await WaitForClientsAsync(waitingForProcessId, token);
            progress?.Report(new("正在备份客户端文件"));
            Directory.CreateDirectory(backup);
            foreach (var file in Directory.EnumerateFiles(extracted, "*", SearchOption.AllDirectories))
            {
                token.ThrowIfCancellationRequested();
                var relative = Path.GetRelativePath(extracted, file);
                var target = ResolveClientPath(relative);
                var old = Path.Combine(backup, relative);
                Directory.CreateDirectory(Path.GetDirectoryName(old)!);
                var existed = File.Exists(target);
                if (existed) File.Copy(target, old, true);
                files.Add((relative, target, existed));
            }
            WriteState("switching", manifest.Version, current, "正在替换客户端文件", backup,
                files.Select(x => x.Relative).ToArray(), files.Where(x => x.Existed).Select(x => x.Relative).ToArray());
            progress?.Report(new("正在替换客户端文件", 0, files.Count));
            for (var index = 0; index < files.Count; index++)
            {
                var (relative, target, _) = files[index];
                token.ThrowIfCancellationRequested();
                var file = Path.Combine(extracted, relative);
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                var temp = target + ".update-" + Guid.NewGuid().ToString("N");
                File.Copy(file, temp, true);
                File.Move(temp, target, true);
                progress?.Report(new("正在替换客户端文件", index + 1, files.Count));
            }
            if (UpdatePackage.ReadClientVersion(launcher) != manifest.Version)
                throw new InvalidDataException("替换后的客户端版本与目标版本不一致。");
            var acknowledgmentRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Novora", "updates");
            Directory.CreateDirectory(acknowledgmentRoot);
            var acknowledgment = Path.Combine(acknowledgmentRoot, "client-ack-" + Guid.NewGuid().ToString("N") + ".json");
            progress?.Report(new("正在启动新版控制中心"));
            RestartAsUser(launcher, manifest.Version, acknowledgment);
            progress?.Report(new("正在等待新版控制中心确认"));
            await WaitForAcknowledgmentAsync(acknowledgment, manifest.Version, token);
            progress?.Report(new("正在恢复托盘"));
            Restart(restartTray, null);
            WriteState("succeeded", manifest.Version, current, "新版控制中心已启动并报告目标客户端版本", backup,
                files.Select(x => x.Relative).ToArray(), files.Where(x => x.Existed).Select(x => x.Relative).ToArray());
            try { File.Delete(acknowledgment); } catch { }
        }
        catch (Exception error)
        {
            progress?.Report(new("客户端更新失败，正在恢复旧版"));
            Exception? rollbackError = null;
            foreach (var (relative, target, existed) in files.AsEnumerable().Reverse())
            {
                try
                {
                    var old = Path.Combine(backup, relative);
                    if (existed && File.Exists(old)) File.Copy(old, target, true);
                    else if (File.Exists(target)) File.Delete(target);
                }
                catch (Exception restoreError) { rollbackError ??= restoreError; }
            }
            if (rollbackError is not null)
            {
                preserveBackup = true;
                WriteState("repair-required", manifest.Version, current, "客户端文件回滚未完成；可从 Windows 设置独立恢复", backup,
                    files.Select(x => x.Relative).ToArray(), files.Where(x => x.Existed).Select(x => x.Relative).ToArray());
                throw new ClientUpdateRecoveryException("客户端文件回滚未完成，请检查更新记录并使用保留的旧文件备份修复。", new AggregateException(error, rollbackError));
            }
            progress?.Report(new("旧版客户端已恢复"));
            WriteState("failed", manifest.Version, current, "客户端文件替换失败，旧版已恢复");
            throw;
        }
        finally
        {
            try { if (Directory.Exists(staging)) Directory.Delete(staging, true); } catch { }
            try { if (!preserveBackup && Directory.Exists(backup)) Directory.Delete(backup, true); } catch { }
        }
    }

    public UpdateState? ReadState() => File.Exists(StatePath)
        ? System.Text.Json.JsonSerializer.Deserialize<UpdateState>(File.ReadAllText(StatePath), UpdatePackage.Json) : null;

    private void WriteState(string phase, string target, string previous, string detail, string? backup = null,
        string[]? files = null, string[]? previousFiles = null) =>
        UpdatePackage.WriteAtomic(StatePath, new UpdateState(phase, target, new ActiveVersion(previous, "."), detail,
            DateTimeOffset.Now, ClientBackupDirectory: backup, ClientFiles: files, ClientPreviousFiles: previousFiles));

    public async Task RecoverAsync(int? parentProcessId, CancellationToken token)
    {
        var state = ReadState() ?? throw new InvalidOperationException("没有客户端更新恢复记录。");
        if (state.Phase is not ("switching" or "verifying" or "rolling-back" or "repair-required") ||
            state.ClientBackupDirectory is null || state.ClientFiles is null || state.ClientPreviousFiles is null)
            throw new InvalidOperationException("当前没有可恢复的客户端更新。");
        var backup = Path.GetFullPath(state.ClientBackupDirectory);
        var backupRoot = Path.GetFullPath(Path.Combine(root, "updater")) + Path.DirectorySeparatorChar;
        if (!backup.StartsWith(backupRoot, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("客户端备份路径无效。");
        await WaitForClientsAsync(parentProcessId, token);
        try
        {
            progress?.Report(new("正在恢复上一客户端版本"));
            WriteState("rolling-back", state.TargetVersion, state.Previous.Version, "正在恢复上一客户端版本", backup, state.ClientFiles, state.ClientPreviousFiles);
            var previous = state.ClientPreviousFiles.ToHashSet(StringComparer.OrdinalIgnoreCase);
            foreach (var relative in state.ClientFiles.Reverse())
            {
                var target = ResolveClientPath(relative);
                if (previous.Contains(relative)) File.Copy(Path.Combine(backup, relative), target, true);
                else if (File.Exists(target)) File.Delete(target);
            }
            if (UpdatePackage.ReadClientVersion(Path.Combine(root, "NovoraLauncher.exe")) != state.Previous.Version)
                throw new InvalidDataException("恢复后的客户端版本与原版本不一致。");
            WriteState("rolled-back", state.TargetVersion, state.Previous.Version, "客户端文件已独立恢复", backup, state.ClientFiles, state.ClientPreviousFiles);
            progress?.Report(new("客户端旧版已恢复"));
            try { Directory.Delete(backup, true); } catch { }
        }
        catch (Exception error)
        {
            WriteState("repair-required", state.TargetVersion, state.Previous.Version, "客户端恢复未完成，旧文件备份仍保留", backup, state.ClientFiles, state.ClientPreviousFiles);
            throw new ClientUpdateRecoveryException("客户端恢复未完成，备份已保留，请使用完整安装包修复。", error);
        }
    }

    private string ResolveClientPath(string relative)
    {
        var normalized = relative.Replace('/', Path.DirectorySeparatorChar);
        var target = Path.GetFullPath(Path.Combine(root, normalized));
        var prefix = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        if (!target.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) || normalized.Equals("updater\\NovoraUpdater.exe", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("客户端 payload 路径无效。");
        return target;
    }

    private static async Task WaitForClientsAsync(int? parentId, CancellationToken token)
    {
        var processes = Process.GetProcesses().Where(p => p.Id != Environment.ProcessId &&
            (p.ProcessName.Equals("NovoraLauncher", StringComparison.OrdinalIgnoreCase) || p.ProcessName.Equals("NovoraTray", StringComparison.OrdinalIgnoreCase) || p.Id == parentId)).ToArray();
        try
        {
            foreach (var process in processes) { try { process.CloseMainWindow(); } catch { } }
            var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(15);
            while (DateTime.UtcNow < deadline && processes.Any(p => !p.HasExited)) { token.ThrowIfCancellationRequested(); await Task.Delay(100, token); }
            if (processes.Any(p => !p.HasExited)) throw new IOException("客户端仍在运行或文件被占用；未强制关闭进程，请退出客户端后重试。");
        }
        finally { foreach (var process in processes) process.Dispose(); }
    }

    private static void RestartAsUser(string path, string version, string acknowledgment)
    {
        var args = $"\"{path}\" --updates --update-target-version {version} --update-ack-file \"{acknowledgment}\"";
        Process.Start(new ProcessStartInfo("explorer.exe", args) { UseShellExecute = true });
    }

    private static async Task WaitForAcknowledgmentAsync(string path, string version, CancellationToken token)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(30);
        while (DateTime.UtcNow < deadline)
        {
            token.ThrowIfCancellationRequested();
            if (File.Exists(path))
            {
                var ack = System.Text.Json.JsonSerializer.Deserialize<ClientUpdateAcknowledgment>(File.ReadAllText(path), UpdatePackage.Json);
                if (ack?.Version == version) return;
                throw new InvalidDataException("新版控制中心回报的版本与更新目标不一致。");
            }
            await Task.Delay(200, token);
        }
        throw new TimeoutException("等待新版控制中心启动与版本回执超时。");
    }

    private sealed record ClientUpdateAcknowledgment(string Version);

    private static Process? Restart(string? path, string? argument)
    {
        if (string.IsNullOrWhiteSpace(path) || !File.Exists(path)) return null;
        var args = argument is null ? $"\"{path}\"" : $"\"{path}\" {argument}";
        return Process.Start(new ProcessStartInfo("explorer.exe", args) { UseShellExecute = true });
    }
}
