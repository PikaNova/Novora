using System.IO.Compression;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Novora.Update;

public sealed record ReleaseManifest(int Format, string Version, string MinimumVersion, string MinimumUpdater,
    string Platform, int NodeMajor, string DatabaseMode, string Notes, string PackageUrl, long Size, string Sha256,
    string[]? Migrations = null, SetupAsset? Setup = null, string PayloadType = "server",
    ComponentRequirement[]? Requires = null);
public sealed record SetupAsset(string Url, long Size, string Sha256);
public sealed record UpdateTrust(string Repository, string PublicKeyPem, string? AuthorBaseUrl = null);
public sealed record UpdateProgress(string Item, long Current = 0, long? Total = null);
public sealed record ComponentRequirement(string Component, string MinimumVersion, string? MaximumVersion = null);

public static class UpdatePackage
{
    public const string UpdaterVersion = "1.0.0";
    public const long MaximumPackageBytes = 1024L * 1024 * 1024;
    public const string AuthorHost = "update.pikachu2026.space";
    public const string LegacyAuthorHost = "telemetry.pikachu2026.space";
    public const string ServerPayload = "server";
    public const string WebPayload = "web";
    public const string ApiPayload = "api";
    public const string ClientPayload = "client";

    private static bool IsAuthorHost(string host) =>
        string.Equals(host, AuthorHost, StringComparison.OrdinalIgnoreCase) ||
        string.Equals(host, LegacyAuthorHost, StringComparison.OrdinalIgnoreCase);

    public static bool SupportsApplicationUpdate(ReleaseManifest manifest, string currentVersion) =>
        manifest.PayloadType == ServerPayload && manifest.NodeMajor == 24 && manifest.DatabaseMode == "backward-compatible" &&
        ParseVersion(currentVersion) >= ParseVersion(manifest.MinimumVersion) &&
        ParseVersion(UpdaterVersion) >= ParseVersion(manifest.MinimumUpdater);
    public static bool SupportsClientUpdate(ReleaseManifest manifest, string currentVersion) =>
        manifest.PayloadType == ClientPayload && ParseVersion(currentVersion) < ParseVersion(manifest.Version) &&
        ParseVersion(currentVersion) >= ParseVersion(manifest.MinimumVersion) &&
        ParseVersion(UpdaterVersion) >= ParseVersion(manifest.MinimumUpdater);

    public static bool SupportsWebUpdate(ReleaseManifest manifest, string currentVersion) =>
        manifest.PayloadType == WebPayload && ParseVersion(currentVersion) < ParseVersion(manifest.Version) &&
        ParseVersion(currentVersion) >= ParseVersion(manifest.MinimumVersion) &&
        ParseVersion(UpdaterVersion) >= ParseVersion(manifest.MinimumUpdater);

    public static bool SupportsApiUpdate(ReleaseManifest manifest, string currentVersion) =>
        manifest.PayloadType == ApiPayload && ParseVersion(currentVersion) < ParseVersion(manifest.Version) &&
        ParseVersion(currentVersion) >= ParseVersion(manifest.MinimumVersion) &&
        ParseVersion(UpdaterVersion) >= ParseVersion(manifest.MinimumUpdater) &&
        manifest.NodeMajor == 24 && manifest.DatabaseMode == "backward-compatible";

    public static string ReadClientVersion(string path)
    {
        if (!File.Exists(path)) throw new FileNotFoundException("找不到客户端主程序。", path);
        var info = FileVersionInfo.GetVersionInfo(path);
        var value = info.ProductVersion ?? info.FileVersion ?? "";
        var match = Regex.Match(value, @"\d+\.\d+\.\d+");
        if (!match.Success) throw new InvalidDataException("客户端文件未包含有效版本信息。");
        ParseVersion(match.Value);
        return match.Value;
    }
    public static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, PropertyNameCaseInsensitive = true };

    public static Version ParseVersion(string value)
    {
        if (!Regex.IsMatch(value, @"^\d+\.\d+\.\d+$") || !System.Version.TryParse(value, out var version))
            throw new InvalidDataException("版本号必须为稳定版 major.minor.patch。");
        return version;
    }

    public static void ValidateTrust(UpdateTrust trust)
    {
        if (trust.Repository != "PikaNova/Novora") throw new InvalidDataException("更新仓库不属于可信发行方。");
        ValidateAuthorBaseUrl(trust.AuthorBaseUrl);
        try
        {
            using var rsa = RSA.Create();
            rsa.ImportFromPem(trust.PublicKeyPem);
            if (rsa.KeySize < 2048) throw new InvalidDataException("可信签名公钥至少需要 RSA 2048 位。");
        }
        catch (Exception error) when (error is ArgumentException or CryptographicException)
        { throw new InvalidDataException("可信签名公钥无效。", error); }
    }

    public static ReleaseManifest VerifyManifest(byte[] bytes, byte[] signature, UpdateTrust trust, string currentVersion, bool requireNewer = true)
    {
        if (bytes.Length > 64 * 1024 || signature.Length > 1024) throw new InvalidDataException("更新清单过大。");
        using var rsa = RSA.Create();
        rsa.ImportFromPem(trust.PublicKeyPem);
        if (rsa.KeySize < 2048 || !rsa.VerifyData(bytes, signature, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1))
            throw new InvalidDataException("更新签名无效，未安装更新。");
        var manifest = JsonSerializer.Deserialize<ReleaseManifest>(bytes, Json) ?? throw new InvalidDataException("更新清单为空。");
        var target = ParseVersion(manifest.Version);
        ParseVersion(manifest.MinimumVersion);
        ParseVersion(manifest.MinimumUpdater);
        if (manifest.Format != 1 || manifest.Platform != "win-x64")
            throw new InvalidDataException("此发布需要完整安装包。");
        if (manifest.PayloadType is not (ServerPayload or WebPayload or ApiPayload or ClientPayload))
            throw new InvalidDataException("更新 payload 类型无效。");
        if (manifest.PayloadType is WebPayload or ClientPayload && (manifest.DatabaseMode != "none" || manifest.NodeMajor != 0))
            throw new InvalidDataException("Web 或客户端 payload 不得包含服务端运行时或数据库模式。");
        if (manifest.PayloadType == ApiPayload && (manifest.NodeMajor != 24 || manifest.DatabaseMode != "backward-compatible"))
            throw new InvalidDataException("API payload 必须声明 Node 24 和向后兼容数据库模式。");
        if (requireNewer && target <= ParseVersion(currentVersion)) throw new InvalidDataException("该包不是较新的版本，禁止降级或重复安装。");
        if (manifest.Size <= 0 || manifest.Size > MaximumPackageBytes || !Regex.IsMatch(manifest.Sha256 ?? "", "^[A-Fa-f0-9]{64}$"))
            throw new InvalidDataException("更新包大小或摘要无效。");
        ValidateDownloadUrl(manifest.PackageUrl);
        if (manifest.Setup is { } setup)
        {
            if (setup.Size <= 0 || setup.Size > 4L * MaximumPackageBytes || !Regex.IsMatch(setup.Sha256 ?? "", "^[A-Fa-f0-9]{64}$"))
                throw new InvalidDataException("完整安装包大小或摘要无效。");
            ValidateDownloadUrl(setup.Url);
        }
        if (manifest.Migrations is { } migrations && (migrations.Length > 100 || migrations.Distinct(StringComparer.OrdinalIgnoreCase).Count() != migrations.Length ||
            migrations.Any(p => !Regex.IsMatch(p, @"^migrations/[0-9]+_[A-Za-z0-9_]+\.sql$"))))
            throw new InvalidDataException("数据库迁移文件列表无效。");
        ValidateRequirements(manifest);
        return manifest;
    }

    public static void ValidateRequirements(ReleaseManifest manifest)
    {
        var expected = manifest.PayloadType switch
        {
            WebPayload => ApiPayload,
            ApiPayload => WebPayload,
            _ => null
        };
        if (manifest.Requires is not { } requirements)
        {
            if (expected is not null)
                throw new InvalidDataException($"{manifest.PayloadType} payload 必须声明其兼容的 {expected} 版本范围。");
            return;
        }
        if (requirements.Length > 8 || requirements.GroupBy(x => x.Component, StringComparer.OrdinalIgnoreCase).Any(x => x.Count() != 1))
            throw new InvalidDataException("组件兼容要求重复或过多。");
        if (expected is not null && (requirements.Length != 1 || requirements[0].Component != expected))
            throw new InvalidDataException($"{manifest.PayloadType} payload 必须声明其兼容的 {expected} 版本范围。");
        foreach (var requirement in requirements)
        {
            if (requirement.Component is not (WebPayload or ApiPayload) || string.IsNullOrWhiteSpace(requirement.Component))
                throw new InvalidDataException("组件兼容要求只能引用 web 或 api。");
            var minimum = ParseVersion(requirement.MinimumVersion);
            if (requirement.MaximumVersion is { } maximumText && minimum > ParseVersion(maximumText))
                throw new InvalidDataException("组件兼容要求的版本范围无效。");
        }
    }

    // Download locations are authorized by the signed manifest, not by a hosting provider.
    public static void ValidateDownloadUrl(string url)
    {
        if (string.IsNullOrWhiteSpace(url) || url.Length > 2048 ||
            !Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps ||
            string.IsNullOrEmpty(uri.Host) || uri.UserInfo.Length != 0 || uri.Fragment.Length != 0)
            throw new InvalidDataException("更新下载地址必须为不含用户凭据和片段的 HTTPS 地址。");
    }

    // GitHub fallback metadata must still come from the configured release repository.
    public static void ValidateAssetUrl(string url, string repository)
    {
        if (!Regex.IsMatch(repository, @"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")) throw new InvalidDataException("更新仓库无效。");
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme != "https" || uri.Host != "github.com" || !uri.IsDefaultPort || uri.UserInfo.Length != 0 ||
            !uri.AbsolutePath.StartsWith($"/{repository}/releases/download/", StringComparison.Ordinal) || uri.Query.Length != 0 || uri.Fragment.Length != 0)
            throw new InvalidDataException("更新地址不属于可信发布仓库。");
    }

    public static Uri ValidateAuthorBaseUrl(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) throw new InvalidDataException("未配置作者端 Windows 更新地址。");
        if (!Uri.TryCreate(value.Trim(), UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps ||
            !uri.IsDefaultPort || uri.UserInfo.Length != 0 || uri.Query.Length != 0 || uri.Fragment.Length != 0 ||
            !IsAuthorHost(uri.Host) ||
            (uri.AbsolutePath is not ("" or "/")))
            throw new InvalidDataException("作者端更新地址不属于受信 HTTPS 服务。");
        return uri;
    }

    public static Uri AuthorManifestUri(string? value)
    {
        var baseUri = ValidateAuthorBaseUrl(value);
        return new Uri($"{baseUri.Scheme}://{baseUri.Host}/api/release-manifest?platform=win-x64&channel=stable");
    }

    public static Uri AuthorEventsUri(string? value)
    {
        var baseUri = ValidateAuthorBaseUrl(value);
        return new Uri($"{baseUri.Scheme}://{baseUri.Host}/api/release-manifest?platform=win-x64&resource=events");
    }

    public static byte[] DecodeBase64(string value, int maximum, string name)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Length > ((maximum + 2) / 3) * 4 ||
            !Regex.IsMatch(value, @"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$"))
            throw new InvalidDataException($"作者端{name}编码无效。");
        try
        {
            var bytes = Convert.FromBase64String(value);
            if (bytes.Length > maximum) throw new InvalidDataException($"作者端{name}超过大小限制。");
            return bytes;
        }
        catch (FormatException error) { throw new InvalidDataException($"作者端{name}编码无效。", error); }
    }

    public static async Task VerifyPayloadAsync(string path, ReleaseManifest manifest, CancellationToken token)
    {
        await using var stream = File.OpenRead(path);
        if (stream.Length != manifest.Size) throw new InvalidDataException("更新包长度不匹配。");
        var digest = Convert.ToHexString(await SHA256.HashDataAsync(stream, token));
        if (!digest.Equals(manifest.Sha256, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("更新包完整性校验失败。");
    }

    public static void ExtractPayload(string archivePath, string destination, IProgress<UpdateProgress>? progress, CancellationToken token, string payloadType = ServerPayload)
    {
        if (payloadType is not (ServerPayload or WebPayload or ApiPayload or ClientPayload)) throw new InvalidDataException("更新 payload 类型无效。");
        using var archive = ZipFile.OpenRead(archivePath);
        if (archive.Entries.Count > 100000) throw new InvalidDataException("更新包文件过多。");
        long total = 0;
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in archive.Entries)
        {
            var name = entry.FullName.Replace('\\', '/');
            var parts = name.Split('/');
            if (name.StartsWith('/') || parts.Any(p => p is "." or ".." || p.Contains(':') || p.TrimEnd(' ', '.') != p) ||
                !names.Add(name.TrimEnd('/')) || ((entry.ExternalAttributes >> 16) & 0xF000) == 0xA000)
                throw new InvalidDataException("更新包包含非法或重复路径。");
            ValidatePayloadBoundary(payloadType, name);
            var clientRootFile = name is "NovoraLauncher.exe" or "NovoraLauncher.dll" or "NovoraLauncher.deps.json" or "NovoraLauncher.runtimeconfig.json" or "Novora.Ui.dll" or "Novora.Update.dll";
            var allowed = payloadType switch
            {
                ServerPayload => parts[0] is "dist" or "server-build" or "node_modules" or "migrations" || name is "package.json" or "package-lock.json",
                WebPayload => parts[0] == "dist",
                ApiPayload => parts[0] is "server-build" or "node_modules" or "migrations" || name is "package.json" or "package-lock.json",
                _ => parts.Length > 1 ? parts[0] == "tray" : clientRootFile
            };
            if (!allowed) throw new InvalidDataException("更新包包含不属于该 payload 类型的文件。");
            total = checked(total + entry.Length);
            if (total > 4 * MaximumPackageBytes) throw new InvalidDataException("解压体积超过限制。");
        }
        var prefix = Path.GetFullPath(destination).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        Directory.CreateDirectory(destination);
        long current = 0;
        var copyBuffer = new byte[128 * 1024];
        foreach (var entry in archive.Entries)
        {
            token.ThrowIfCancellationRequested();
            var target = Path.GetFullPath(Path.Combine(destination, entry.FullName.Replace('/', Path.DirectorySeparatorChar)));
            if (!target.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("解压路径越界。");
            if (entry.FullName.EndsWith('/')) { Directory.CreateDirectory(target); continue; }
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            using (var input = entry.Open())
            using (var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                long written = 0;
                int count;
                while ((count = input.Read(copyBuffer)) > 0)
                {
                    token.ThrowIfCancellationRequested();
                    written += count;
                    if (written > entry.Length) throw new InvalidDataException("解压文件大小与归档目录不一致。");
                    output.Write(copyBuffer, 0, count);
                }
                if (written != entry.Length) throw new InvalidDataException("解压文件不完整。");
            }
            current += entry.Length;
            progress?.Report(new("正在解压应用文件", current, total));
        }
        var requiredFiles = payloadType switch
        {
            ServerPayload => new[] { "dist/index.html", "server-build/server/serve.js", "package.json", "node_modules" },
            WebPayload => new[] { "dist/index.html" },
            ApiPayload => new[] { "server-build/server/serve.js", "package.json", "node_modules" },
            _ => new[] { "NovoraLauncher.exe", "tray/NovoraTray.exe" }
        };
        foreach (var required in requiredFiles)
            if (!Path.Exists(Path.Combine(destination, required))) throw new InvalidDataException("更新包缺少必要文件：" + required);
    }

    /// <summary>
    /// Business payloads are never allowed to carry the Windows support layer.
    /// Keep this check separate from the per-payload allow-list so future payload
    /// additions cannot accidentally turn a business archive into a maintenance update.
    /// </summary>
    public static void ValidatePayloadBoundary(string payloadType, string relativePath)
    {
        if (payloadType is not (ServerPayload or WebPayload or ApiPayload)) return;
        var path = relativePath.Replace('\\', '/').TrimStart('/');
        if (path.Length == 0) throw new InvalidDataException("更新包包含空路径。");
        var first = path.Split('/')[0];
        if (first.Equals("updater", StringComparison.OrdinalIgnoreCase) ||
            first.Equals("maintenance", StringComparison.OrdinalIgnoreCase) ||
            first.Equals("runtime", StringComparison.OrdinalIgnoreCase) ||
            first.Equals("postgres", StringComparison.OrdinalIgnoreCase) ||
            path.Equals("NovoraServiceHost.exe", StringComparison.OrdinalIgnoreCase) ||
            path.Equals("NovoraMaintenance.exe", StringComparison.OrdinalIgnoreCase) ||
            path.Equals("NovoraUpdater.exe", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException($"{payloadType} 业务 payload 不得包含 Windows 支持层文件。");
    }

    public static bool RequirementsSatisfied(ReleaseManifest manifest, string webVersion, string apiVersion)
    {
        ValidateRequirements(manifest);
        var installed = new Dictionary<string, Version>(StringComparer.OrdinalIgnoreCase)
        {
            [WebPayload] = ParseVersion(webVersion),
            [ApiPayload] = ParseVersion(apiVersion)
        };
        return (manifest.Requires ?? []).All(requirement =>
        {
            var version = installed[requirement.Component];
            return version >= ParseVersion(requirement.MinimumVersion) &&
                (requirement.MaximumVersion is null || version <= ParseVersion(requirement.MaximumVersion));
        });
    }

    public static void ValidateMigrationSql(string sql)
    {
        if (string.IsNullOrWhiteSpace(sql)) throw new InvalidDataException("迁移 SQL 不能为空。");
        var code = StripSqlCommentsAndStrings(sql);
        foreach (var line in code.Split('\n'))
            if (line.TrimStart().StartsWith('\\')) throw new InvalidDataException("迁移 SQL 不得包含 psql 元命令。");
        if (Regex.IsMatch(code, @"\b(BEGIN|COMMIT|ROLLBACK)\b", RegexOptions.IgnoreCase))
            throw new InvalidDataException("迁移 SQL 不得包含事务控制语句。");
        var forbidden = @"\b(VACUUM|CLUSTER|REINDEX\s+CONCURRENTLY|CREATE\s+(DATABASE|TABLESPACE|ROLE|USER)|DROP\s+(DATABASE|TABLESPACE|ROLE|USER)|ALTER\s+SYSTEM|CREATE\s+(UNIQUE\s+)?INDEX\s+CONCURRENTLY|DROP\s+INDEX\s+CONCURRENTLY|REFRESH\s+MATERIALIZED\s+VIEW\s+CONCURRENTLY|DISCARD)\b";
        if (Regex.IsMatch(code, forbidden, RegexOptions.IgnoreCase))
            throw new InvalidDataException("迁移 SQL 包含不允许的事务外操作。");
    }

    private static string StripSqlCommentsAndStrings(string sql)
    {
        var output = new System.Text.StringBuilder(sql.Length);
        var single = false; string? dollarTag = null; var lineComment = false; var blockDepth = 0;
        for (var i = 0; i < sql.Length; i++)
        {
            var c = sql[i]; var next = i + 1 < sql.Length ? sql[i + 1] : '\0';
            if (lineComment) { if (c == '\n') { lineComment = false; output.Append(c); } continue; }
            if (blockDepth > 0) { if (c == '/' && next == '*') { blockDepth++; i++; } else if (c == '*' && next == '/') { blockDepth--; i++; } continue; }
            if (dollarTag is not null)
            {
                if (c == '$' && sql.AsSpan(i).StartsWith(dollarTag, StringComparison.Ordinal)) { i += dollarTag.Length - 1; dollarTag = null; }
                continue;
            }
            if (single) { if (c == '\'' && next == '\'') i++; else if (c == '\'') single = false; continue; }
            if (c == '-' && next == '-') { lineComment = true; i++; continue; }
            if (c == '/' && next == '*') { blockDepth = 1; i++; continue; }
            if (c == '\'') { single = true; continue; }
            if (c == '$')
            {
                var end = sql.IndexOf('$', i + 1);
                if (end >= 0 && (end == i + 1 || Regex.IsMatch(sql[(i + 1)..end], @"^[A-Za-z_][A-Za-z0-9_]*$")))
                { dollarTag = sql[i..(end + 1)]; i = end; continue; }
            }
            output.Append(c);
        }
        return output.ToString();
    }

    public static void WriteAtomic<T>(string path, T value)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try { File.WriteAllText(temp, JsonSerializer.Serialize(value, Json)); File.Move(temp, path, true); }
        finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    public static byte[] ReadBounded(string path, int maximum)
    {
        using var stream = File.OpenRead(path);
        if (stream.Length > maximum) throw new InvalidDataException("更新元数据超过大小限制。");
        var buffer = new byte[checked((int)stream.Length)];
        stream.ReadExactly(buffer);
        return buffer;
    }
}
