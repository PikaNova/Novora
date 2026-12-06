using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Novora.Update;

// Signing key is read from a release-runner file path, never from a command-line secret value.
string? packageUrl = null;
var payloadType = "server";
string? requiresComponent = null;
string? requiresMinimum = null;
string? requiresMaximum = null;
for (var i = 0; i < args.Length - 1; i++)
{
    if (args[i] == "--package-url") { packageUrl = args[i + 1]; args = args[..i].Concat(args[(i + 2)..]).ToArray(); i--; }
    else if (args[i] == "--payload-type") { payloadType = args[i + 1]; args = args[..i].Concat(args[(i + 2)..]).ToArray(); i--; }
    else if (args[i] is "--requires-api-min" or "--requires-web-min")
    {
        var component = args[i] == "--requires-api-min" ? UpdatePackage.ApiPayload : UpdatePackage.WebPayload;
        if (requiresComponent is not null && requiresComponent != component) throw new InvalidDataException("组件兼容要求不能同时指向 web 和 api。");
        if (requiresMinimum is not null) throw new InvalidDataException("组件兼容最低版本参数重复。");
        requiresComponent = component;
        requiresMinimum = args[i + 1]; args = args[..i].Concat(args[(i + 2)..]).ToArray(); i--;
    }
    else if (args[i] is "--requires-api-max" or "--requires-web-max")
    {
        var component = args[i] == "--requires-api-max" ? UpdatePackage.ApiPayload : UpdatePackage.WebPayload;
        if (requiresComponent is not null && requiresComponent != component) throw new InvalidDataException("组件兼容要求不能同时指向 web 和 api。");
        if (requiresMaximum is not null) throw new InvalidDataException("组件兼容最高版本参数重复。");
        requiresComponent = component;
        requiresMaximum = args[i + 1]; args = args[..i].Concat(args[(i + 2)..]).ToArray(); i--;
    }
}
if (args.Length is not (6 or 8))
{
    Console.Error.WriteLine("Usage: packager <staged-app> <output> <repository> <minimum-version> <notes-file> <private-key-pem-file> [<setup-file> <setup-url>] [--package-url <https-url>] [--payload-type server|web|api|client] [--requires-api-min <version> --requires-api-max <version>] [--requires-web-min <version> --requires-web-max <version>]");
    return 1;
}
var stage = Path.GetFullPath(args[0]);
var output = Path.GetFullPath(args[1]);
if (output.Equals(stage, StringComparison.OrdinalIgnoreCase) || output.StartsWith(stage.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
    throw new InvalidOperationException("更新输出目录不能放在打包输入目录内。");
using var package = JsonDocument.Parse(File.ReadAllText(Path.Combine(stage, "package.json")));
var version = package.RootElement.GetProperty("version").GetString()!;
UpdatePackage.ParseVersion(version);
UpdatePackage.ParseVersion(args[3]);
if (payloadType is not ("server" or "web" or "api" or "client")) throw new InvalidDataException("payload 类型必须为 server、web、api 或 client。");
var expectedRequirement = payloadType switch { "web" => UpdatePackage.ApiPayload, "api" => UpdatePackage.WebPayload, _ => null };
if (expectedRequirement is null && requiresComponent is not null)
    throw new InvalidDataException("只有 web 或 api payload 可以声明组件兼容范围。");
if (expectedRequirement is not null && requiresComponent != expectedRequirement)
    throw new InvalidDataException($"{payloadType} payload 必须声明 {expectedRequirement} 兼容范围。");
ComponentRequirement[]? requirements = null;
if (expectedRequirement is not null)
{
    if (requiresMinimum is null || requiresMaximum is null) throw new InvalidDataException($"{payloadType} payload 必须同时声明最低和最高兼容版本。");
    UpdatePackage.ParseVersion(requiresMinimum);
    UpdatePackage.ParseVersion(requiresMaximum);
    requirements = [new ComponentRequirement(expectedRequirement, requiresMinimum, requiresMaximum)];
}
else if (requiresMinimum is not null || requiresMaximum is not null)
    throw new InvalidDataException("组件兼容范围参数不完整。");
var name = $"Novora-{payloadType switch { "server" => "App", "web" => "Web", "api" => "Api", _ => "Client" }}-{version}-win-x64.zip";
var url = packageUrl ?? $"https://github.com/{args[2]}/releases/download/v{version}/{name}";
UpdatePackage.ValidateDownloadUrl(url);
var migrationDirectory = Path.Combine(stage, "update-migrations");
var migrationFiles = payloadType is "server" or "api" && Directory.Exists(migrationDirectory)
    ? Directory.GetFiles(migrationDirectory, "*.sql").Order(StringComparer.Ordinal).ToArray() : [];
foreach (var migration in migrationFiles) UpdatePackage.ValidateMigrationSql(File.ReadAllText(migration));
Directory.CreateDirectory(output);
var payload = Path.Combine(output, name);
if (File.Exists(payload)) throw new IOException("输出包已存在，请使用新的输出目录。");
using (var zip = ZipFile.Open(payload, ZipArchiveMode.Create))
{
    var directories = payloadType switch
    {
        "server" => new[] { "dist", "server-build", "node_modules" },
        "web" => new[] { "dist" },
        "api" => new[] { "server-build", "node_modules" },
        _ => new[] { "tray" }
    };
    foreach (var directory in directories)
    {
        var source = Path.Combine(stage, directory);
        if (!Directory.Exists(source)) throw new DirectoryNotFoundException("缺少已构建应用目录：" + directory);
        var options = new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint };
        foreach (var file in Directory.EnumerateFiles(source, "*", options))
            zip.CreateEntryFromFile(file, Path.GetRelativePath(stage, file).Replace('\\', '/'), CompressionLevel.Optimal);
    }
    if (payloadType is "server" or "api")
        foreach (var file in new[] { "package.json", "package-lock.json" }) zip.CreateEntryFromFile(Path.Combine(stage, file), file);
    else if (payloadType == "client")
        foreach (var file in Directory.EnumerateFiles(stage, "*", new EnumerationOptions { RecurseSubdirectories = false }))
        {
            var filename = Path.GetFileName(file);
            if (filename is "NovoraLauncher.exe" or "NovoraLauncher.dll" or "NovoraLauncher.deps.json" or "NovoraLauncher.runtimeconfig.json" or "Novora.Ui.dll" or "Novora.Update.dll")
                zip.CreateEntryFromFile(file, filename, CompressionLevel.Optimal);
        }
    // Only explicitly selected, additive transactional migrations belong here, never all historical migrations.
    if (migrationFiles.Length > 0)
        foreach (var file in migrationFiles)
        {
            zip.CreateEntryFromFile(file, "migrations/" + Path.GetFileName(file));
        }
}
var migrations = migrationFiles.Select(x => "migrations/" + Path.GetFileName(x)).ToArray();
string hash;
using (var payloadStream = File.OpenRead(payload)) hash = Convert.ToHexString(SHA256.HashData(payloadStream));
SetupAsset? setup = null;
if (args.Length == 8)
{
    UpdatePackage.ValidateDownloadUrl(args[7]);
    using var setupStream = File.OpenRead(args[6]);
    setup = new(args[7], setupStream.Length, Convert.ToHexString(SHA256.HashData(setupStream)));
}
var isApi = payloadType is "server" or "api";
var manifest = new ReleaseManifest(1, version, args[3], UpdatePackage.UpdaterVersion, "win-x64", isApi ? 24 : 0, isApi ? "backward-compatible" : "none",
    File.ReadAllText(args[4]), url, new FileInfo(payload).Length, hash, migrations, setup, payloadType, requirements);
var bytes = JsonSerializer.SerializeToUtf8Bytes(manifest, UpdatePackage.Json);
using var rsa = RSA.Create();
rsa.ImportFromPem(File.ReadAllText(args[5]));
if (rsa.KeySize < 2048) throw new InvalidOperationException("发布签名至少需要 RSA 2048 位。");
var signature = rsa.SignData(bytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
_ = UpdatePackage.VerifyManifest(bytes, signature, new(args[2], rsa.ExportSubjectPublicKeyInfoPem()), args[3]);
File.WriteAllBytes(Path.Combine(output, "release-manifest.json"), bytes);
File.WriteAllBytes(Path.Combine(output, "release-manifest.sig"), signature);
using (var bundle = ZipFile.Open(Path.Combine(output, $"Novora-{payloadType switch { "server" => "App", "web" => "Web", "api" => "Api", _ => "Client" }}-{version}-win-x64.nvu"), ZipArchiveMode.Create))
{
    bundle.CreateEntryFromFile(payload, "payload.zip", CompressionLevel.NoCompression);
    bundle.CreateEntryFromFile(Path.Combine(output, "release-manifest.json"), "release-manifest.json");
    bundle.CreateEntryFromFile(Path.Combine(output, "release-manifest.sig"), "release-manifest.sig");
}
Console.WriteLine($"Signed application update {version} written to {output}. No files were uploaded.");
return 0;
