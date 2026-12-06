using System.Net;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Novora.Update;
using Novora.Updater;

static class UpdateContractTests
{
    private static void Check(bool condition, string name)
    {
        if (!condition) throw new Exception("FAIL: " + name);
        Console.WriteLine("PASS: " + name);
    }

    private static async Task Reject(Func<Task> action, string name)
    {
        try { await action(); }
        catch (Exception error) when (error is InvalidDataException or HttpRequestException or JsonException or ArgumentException or OperationCanceledException)
        { Check(true, name); return; }
        throw new Exception("FAIL: accepted " + name);
    }

    public static async Task RunAsync(ReleaseManifest manifest, byte[] bytes, byte[] signature, RSA rsa, string root)
    {
        var trust = new UpdateTrust("PikaNova/Novora", rsa.ExportSubjectPublicKeyInfoPem(), "https://update.pikachu2026.space");
        var webTarget = manifest with { PayloadType = UpdatePackage.WebPayload, NodeMajor = 0, DatabaseMode = "none",
            Requires = [new ComponentRequirement(UpdatePackage.ApiPayload, "2.8.2", "2.8.4")] };
        var apiTarget = manifest with { PayloadType = UpdatePackage.ApiPayload,
            Requires = [new ComponentRequirement(UpdatePackage.WebPayload, "2.8.2", "2.8.3")] };
        var missingWebRequirement = webTarget with { Requires = null };
        var missingWebBytes = JsonSerializer.SerializeToUtf8Bytes(missingWebRequirement, UpdatePackage.Json);
        await Reject(() => Task.Run(() => UpdatePackage.VerifyManifest(missingWebBytes,
            rsa.SignData(missingWebBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1), trust, "2.8.1")),
            "Signed Web manifest without API requirement is rejected");
        var extraApiRequirement = apiTarget with
        {
            Requires = [new ComponentRequirement(UpdatePackage.WebPayload, "2.8.2"), new ComponentRequirement(UpdatePackage.ApiPayload, "2.8.1")]
        };
        var extraApiBytes = JsonSerializer.SerializeToUtf8Bytes(extraApiRequirement, UpdatePackage.Json);
        await Reject(() => Task.Run(() => UpdatePackage.VerifyManifest(extraApiBytes,
            rsa.SignData(extraApiBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1), trust, "2.8.1")),
            "Signed API manifest with extra requirements is rejected");
        _ = UpdatePackage.VerifyManifest(bytes, signature, trust, "2.8.1");
        Check(true, "Legacy server manifest without component requirements remains valid");
        var legacyClient = manifest with { PayloadType = UpdatePackage.ClientPayload, NodeMajor = 0, DatabaseMode = "none" };
        var legacyClientBytes = JsonSerializer.SerializeToUtf8Bytes(legacyClient, UpdatePackage.Json);
        _ = UpdatePackage.VerifyManifest(legacyClientBytes,
            rsa.SignData(legacyClientBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1), trust, "2.8.1");
        Check(true, "Legacy client manifest without component requirements remains valid");
        var componentPlan = ComponentUpdatePlan.Create(webTarget, apiTarget, "2.8.1", "2.8.1");
        Check(componentPlan.IsCombined && componentPlan.TargetWebVersion == "2.8.2" && componentPlan.TargetApiVersion == "2.8.2",
            "Compatible Web and API targets form one combined update plan");
        try
        {
            _ = ComponentUpdatePlan.Create(webTarget, apiTarget with
            {
                Requires = [new ComponentRequirement(UpdatePackage.WebPayload, "2.8.3")]
            }, "2.8.1", "2.8.1");
            throw new Exception("FAIL: incompatible Web/API targets accepted");
        }
        catch (InvalidDataException) { Check(true, "Incompatible Web/API targets are rejected before maintenance"); }
        string Envelope(byte[] data, byte[] sig, string version = "2.8.2", string repository = "PikaNova/Novora", object? downloads = null) =>
            JsonSerializer.Serialize(new { ok = true, source = "author", available = true, platform = "win-x64", channel = "stable", version, repository,
                manifestBase64 = Convert.ToBase64String(data), signatureBase64 = Convert.ToBase64String(sig), downloads });
        static HttpResponseMessage Json(string body, HttpStatusCode status = HttpStatusCode.OK) => new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        var serverRecommendation = Envelope(bytes, signature);
        using (var handler = new RecordingHandler(_ => Json(serverRecommendation)))
        using (var client = new UpdateClient(handler))
            Check(!(await client.CheckAsync(trust, "2.8.1", "2.8.2", default)).Available,
                "Server recommendation compares the active server version");
        var clientManifest = manifest with { PayloadType = UpdatePackage.ClientPayload, NodeMajor = 0, DatabaseMode = "none" };
        var clientManifestBytes = JsonSerializer.SerializeToUtf8Bytes(clientManifest, UpdatePackage.Json);
        var clientManifestSignature = rsa.SignData(clientManifestBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var clientRecommendation = Envelope(clientManifestBytes, clientManifestSignature);
        using (var handler = new RecordingHandler(_ => Json(clientRecommendation)))
        using (var client = new UpdateClient(handler))
            Check((await client.CheckAsync(trust, "2.8.1", "2.8.2", default)).Available,
                "Client recommendation compares the launcher version");
        var empty = "{\"ok\":true,\"source\":\"author\",\"available\":false,\"platform\":\"win-x64\",\"channel\":\"stable\"}";
        async Task<UpdateCheckResult> Author(string body, string name, bool reject = false)
        {
            using var handler = new RecordingHandler(_ => Json(body));
            using var client = new UpdateClient(handler);
            UpdateCheckResult? result = null;
            if (reject) await Reject(async () => { await client.CheckAsync(trust, "2.8.1", default); }, name);
            else result = await client.CheckAsync(trust, "2.8.1", default);
            Check(handler.Requests.Count == 1 && handler.Requests[0].Url == UpdatePackage.AuthorManifestUri(trust.AuthorBaseUrl).AbsoluteUri, name + ": only author endpoint");
            return result ?? new(false, null);
        }

        Check(!(await Author(empty, "No recommendation")).Available, "No recommendation never falls back to GitHub");
        using (var handler = new RecordingHandler(_ => Json(empty)))
        using (var client = new UpdateClient(handler))
        {
            var legacyTrust = trust with { AuthorBaseUrl = "https://telemetry.pikachu2026.space" };
            var legacy = await client.CheckAsync(legacyTrust, "2.8.1", default);
            Check(!legacy.Available && handler.Requests.Count == 1 &&
                handler.Requests[0].Url == UpdatePackage.AuthorManifestUri(legacyTrust.AuthorBaseUrl).AbsoluteUri,
                "Legacy telemetry author host remains accepted");
        }
        // Preserve formatting and CRLF: verifying a parsed/re-serialized object would fail this signature.
        var raw = Encoding.UTF8.GetBytes(" \r\n" + Encoding.UTF8.GetString(bytes) + "\r\n");
        var rawSignature = rsa.SignData(raw, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var release = (await Author(Envelope(raw, rawSignature), "Raw manifest bytes")).Release!;
        Check(release.Source == "author" && release.ManifestBytes.SequenceEqual(raw) && release.Signature.SequenceEqual(rawSignature), "Original signed bytes survive author response");
        var tampered = raw.ToArray(); tampered[2] ^= 1;
        await Author(Envelope(tampered, rawSignature), "Bad signature does not fall back", true);
        await Author(Envelope(bytes, signature, "2.8.3"), "Envelope version mismatch does not fall back", true);
        await Author(Envelope(bytes, signature, repository: "attacker/Novora"), "Repository mismatch does not fall back", true);
        await Author(Envelope(bytes, signature).Replace("win-x64", "linux-x64"), "Platform mismatch does not fall back", true);
        await Author(Envelope(bytes, signature).Replace(JsonSerializer.Serialize(Convert.ToBase64String(signature)), "\"not base64!\""), "Malformed Base64 does not fall back", true);
        await Author("{\"ok\":true}", "Incomplete response does not fall back", true);
        await Author(new string('x', 256 * 1024 + 1), "Oversized response does not fall back", true);

        var githubJson = JsonSerializer.Serialize(new { draft = false, prerelease = false, tag_name = "v2.8.2", assets = new[] {
            new { name = "release-manifest.json", browser_download_url = "https://github.com/PikaNova/Novora/releases/download/v2.8.2/release-manifest.json" },
            new { name = "release-manifest.sig", browser_download_url = "https://github.com/PikaNova/Novora/releases/download/v2.8.2/release-manifest.sig" } } });
        HttpResponseMessage GitHub(HttpRequestMessage request, byte[]? sig = null, string? listing = null)
        {
            var url = request.RequestUri!;
            return url.Host == "api.github.com" ? Json(listing ?? githubJson) : new(HttpStatusCode.OK) {
                Content = new ByteArrayContent(url.AbsolutePath.EndsWith(".sig") ? sig ?? signature : bytes) };
        }
        foreach (var status in new[] { HttpStatusCode.RequestTimeout, HttpStatusCode.TooManyRequests, HttpStatusCode.InternalServerError, HttpStatusCode.ServiceUnavailable })
        {
            using var handler = new RecordingHandler(request => request.RequestUri!.Host == UpdatePackage.AuthorHost ? Json("{}", status) : GitHub(request));
            using var client = new UpdateClient(handler);
            var result = await client.CheckAsync(trust, "2.8.1", default);
            Check(result is { Available: true, Source: "github", Release.Source: "github" } && handler.Requests.Count == 4 &&
                handler.Requests[1].Url == "https://api.github.com/repos/PikaNova/Novora/releases/latest", $"HTTP {(int)status} uses signed GitHub fallback");
        }
        foreach (var failure in new Exception[] { new HttpRequestException("Simulated DNS failure"), new TaskCanceledException("Simulated author timeout") })
        {
            using var handler = new RecordingHandler(request => request.RequestUri!.Host == UpdatePackage.AuthorHost ? throw failure : GitHub(request));
            using var client = new UpdateClient(handler);
            Check((await client.CheckAsync(trust, "2.8.1", default)).Source == "github", failure.GetType().Name + " uses fallback");
        }
        foreach (var status in new[] { HttpStatusCode.BadRequest, HttpStatusCode.Unauthorized, HttpStatusCode.Forbidden, HttpStatusCode.NotFound, HttpStatusCode.Conflict })
        {
            using var handler = new RecordingHandler(_ => Json("{\"code\":\"RELEASE_VERIFICATION_FAILED\"}", status));
            using var client = new UpdateClient(handler);
            await Reject(async () => { await client.CheckAsync(trust, "2.8.1", default); }, $"HTTP {(int)status} rejected");
            Check(handler.Requests.Count == 1, $"HTTP {(int)status} cannot bypass author through fallback");
        }
        using (var cancel = new CancellationTokenSource())
        using (var handler = new RecordingHandler(_ => { cancel.Cancel(); throw new TaskCanceledException(); }))
        using (var client = new UpdateClient(handler))
        {
            await Reject(async () => { await client.CheckAsync(trust, "2.8.1", cancel.Token); }, "User cancellation stops check");
            Check(handler.Requests.Count == 1, "User cancellation does not start fallback");
        }
        using (var handler = new RecordingHandler(request => request.RequestUri!.Host == UpdatePackage.AuthorHost
            ? Json("{}", HttpStatusCode.ServiceUnavailable) : GitHub(request, new byte[256])))
        using (var client = new UpdateClient(handler))
            await Reject(async () => { await client.CheckAsync(trust, "2.8.1", default); }, "GitHub fallback rejects wrong signature");
        using (var handler = new RecordingHandler(request => request.RequestUri!.Host == UpdatePackage.AuthorHost
            ? Json("{}", HttpStatusCode.ServiceUnavailable) : GitHub(request, listing: githubJson.Replace("v2.8.2", "v2.8.3"))))
        using (var client = new UpdateClient(handler))
            await Reject(async () => { await client.CheckAsync(trust, "2.8.1", default); }, "GitHub fallback rejects tag mismatch");

        foreach (var address in new[] { "http://update.pikachu2026.space", "https://update.pikachu2026.space:444/", "https://update.pikachu2026.space/api/", "https://update.pikachu2026.space/?x=1", "https://update.pikachu2026.space/#fragment", "https://user@update.pikachu2026.space", "https://update.pikachu2026.space.evil.example", "https://attacker.example", "" })
        {
            using var handler = new RecordingHandler(_ => Json(empty)); using var client = new UpdateClient(handler);
            await Reject(async () => { await client.CheckAsync(trust with { AuthorBaseUrl = address }, "2.8.1", default); }, "Untrusted author address denied");
            Check(handler.Requests.Count == 0, "Untrusted configuration makes no network request");
        }
        using (var handler = new RecordingHandler(_ => Json(empty)))
        using (var client = new UpdateClient(handler))
        {
            await Reject(async () => { await client.CheckAsync(trust with { PublicKeyPem = "bad key" }, "2.8.1", default); }, "Invalid trust key denied");
            Check(handler.Requests.Count == 0, "Invalid key disables check before network");
        }

        var setupBytes = Encoding.UTF8.GetBytes("isolated setup fixture, never executed");
        var setup = new SetupAsset("https://gitee.com/pikanova/novora/releases/download/v2.8.2/Novora-Setup-2.8.2.exe?download=1", setupBytes.Length, Convert.ToHexString(SHA256.HashData(setupBytes)));
        var fullManifest = manifest with { Setup = setup, NodeMajor = 26 };
        var fullBytes = JsonSerializer.SerializeToUtf8Bytes(fullManifest, UpdatePackage.Json);
        var fullSignature = rsa.SignData(fullBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var full = (await Author(Envelope(fullBytes, fullSignature), "Signed setup metadata")).Release!;
        Check(full.Manifest.Setup == setup && !UpdatePackage.SupportsApplicationUpdate(full.Manifest, "2.8.1"), "Runtime-incompatible release exposes only signed full setup");
        var locations = new ReleaseDownloads("https://gitee.com/pikanova/novora/app.zip?download=1", "https://cdn.example.org/setup.exe");
        var overridden = (await Author(Envelope(fullBytes, fullSignature, downloads: locations), "Author download overrides")).Release!;
        Check(overridden.Manifest == full.Manifest && overridden.ManifestBytes.SequenceEqual(fullBytes) && overridden.Signature.SequenceEqual(fullSignature),
            "Editable locations never modify signed manifest or file metadata");
        Check(overridden.PackageDownloadUrl == locations.PackageUrl && overridden.SetupDownload!.Url == locations.SetupUrl &&
            overridden.SetupDownload.Size == setup.Size && overridden.SetupDownload.Sha256 == setup.Sha256,
            "Author locations preserve signed installer size and hash");
        var locationOnly = (await Author(Envelope(bytes, signature, downloads: new { packageUrl = locations.PackageUrl }), "App-only override")).Release!;
        Check(locationOnly.PackageDownloadUrl == locations.PackageUrl && locationOnly.SetupDownload is null, "App-only release cannot invent an installer");
        var oldEnvelope = Envelope(bytes, signature).Replace(",\"downloads\":null", "");
        Check((await Author(oldEnvelope, "Old author response without downloads")).Release!.PackageDownloadUrl == manifest.PackageUrl,
            "Legacy author responses retain signed download locations");
        foreach (var source in new[] { "github", "offline" })
        {
            var fallback = overridden with { Source = source };
            Check(fallback.PackageDownloadUrl == full.Manifest.PackageUrl && fallback.SetupDownload!.Url == setup.Url,
                "Only author responses may override downloads: " + source);
        }
        foreach (var bad in new object[] { "not-an-object", new { packageUrl = "http://gitee.com/app.zip" }, new { setupUrl = "https://user:password@gitee.com/setup.exe" }, new { packageUrl = 42 } })
            await Author(Envelope(fullBytes, fullSignature, downloads: bad), "Invalid override rejected without fallback", true);
        await Author(Envelope(bytes, signature, downloads: new { setupUrl = locations.SetupUrl }), "Setup override requires signed setup metadata", true);
        using (var handler = new RecordingHandler(request => new(HttpStatusCode.OK) { Content = new ByteArrayContent(
            request.RequestUri!.AbsolutePath.EndsWith(".exe") ? setupBytes : File.ReadAllBytes(Path.Combine(root, "valid/source/payload.zip"))) }))
        using (var client = new UpdateClient(handler))
        {
            await client.DownloadAsync(overridden, Path.Combine(root, "author-overrides"), new Progress<UpdateProgress>(), default);
            var installerPath = Path.Combine(root, "author-overrides/setup.exe");
            await client.DownloadSetupAsync(overridden.SetupDownload!, installerPath, new Progress<UpdateProgress>(), default);
            Check(handler.Requests.Select(x => x.Url).SequenceEqual(new[] { locations.PackageUrl, locations.SetupUrl }), "Both downloads use author-provided locations");
        }
        using (var handler = new RecordingHandler(_ => new(HttpStatusCode.OK) { Content = new ByteArrayContent(new byte[setupBytes.Length]) }))
        using (var client = new UpdateClient(handler))
            await Reject(() => client.DownloadSetupAsync(overridden.SetupDownload!, Path.Combine(root, "bad-override.exe"), new Progress<UpdateProgress>(), default),
                "Author override cannot bypass signed installer hash");
        foreach (var incompatible in new[] { manifest with { MinimumVersion = "2.8.2" }, manifest with { MinimumUpdater = "9.0.0" }, manifest with { DatabaseMode = "destructive" } })
            Check(!UpdatePackage.SupportsApplicationUpdate(incompatible, "2.8.1"), "Compatibility gate prevents unsupported application install");
        var setupPath = Path.Combine(root, "setup-fixture.exe");
        using (var handler = new RecordingHandler(_ => new(HttpStatusCode.OK) { Content = new ByteArrayContent(setupBytes) }))
        using (var client = new UpdateClient(handler))
        {
            await client.DownloadSetupAsync(setup, setupPath, new Progress<UpdateProgress>(), default);
            Check(File.ReadAllBytes(setupPath).SequenceEqual(setupBytes), "Full setup downloaded and hash verified without execution");
            Check(handler.Requests.Single().Url == setup.Url, "Installer uses the exact author-signed Gitee URL");
        }
        File.Delete(setupPath);
        var mirrorManifest = manifest with { PackageUrl = "https://downloads.example.org/app.zip?download=1" };
        var mirrorBytes = JsonSerializer.SerializeToUtf8Bytes(mirrorManifest, UpdatePackage.Json);
        var mirrorSignature = rsa.SignData(mirrorBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var mirror = (await Author(Envelope(mirrorBytes, mirrorSignature), "Author supplies mirror download URL")).Release!;
        using (var handler = new RecordingHandler(_ => new(HttpStatusCode.OK) { Content = new ByteArrayContent(File.ReadAllBytes(Path.Combine(root, "valid/source/payload.zip"))) }))
        using (var client = new UpdateClient(handler))
        {
            await client.DownloadAsync(mirror, Path.Combine(root, "mirror-download"), new Progress<UpdateProgress>(), default);
            Check(handler.Requests.Single().Url == mirrorManifest.PackageUrl, "Application package uses author-signed mirror URL and verifies hash");
        }
        await Author(Envelope(mirrorBytes, signature), "Changing download host without resigning is rejected", true);
        foreach (var address in new[] { "http://gitee.com/app.zip", "file:///C:/app.zip", "https://user:password@gitee.com/app.zip", "https://gitee.com/app.zip#fragment", "" })
        {
            var invalid = manifest with { PackageUrl = address };
            var invalidBytes = JsonSerializer.SerializeToUtf8Bytes(invalid, UpdatePackage.Json);
            await Author(Envelope(invalidBytes, rsa.SignData(invalidBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1)), "Invalid signed download URL rejected", true);
            await Reject(() => clientDownloadInvalid(), "Invalid installer URL rejected before download");
            async Task clientDownloadInvalid()
            {
                using var handler = new RecordingHandler(_ => throw new Exception("Unexpected network request"));
                using var client = new UpdateClient(handler);
                await client.DownloadSetupAsync(setup with { Url = address }, setupPath, new Progress<UpdateProgress>(), default);
            }
        }
        using (var handler = new RecordingHandler(_ => new(HttpStatusCode.OK) { Content = new ByteArrayContent(setupBytes.Select(x => (byte)(x ^ 1)).ToArray()) }))
        using (var client = new UpdateClient(handler))
        {
            await Reject(() => client.DownloadSetupAsync(setup, setupPath, new Progress<UpdateProgress>(), default), "Tampered full setup rejected");
            Check(!File.Exists(setupPath) && !File.Exists(setupPath + ".partial"), "Tampered installer is never presented as verified");
        }

        var state = Path.Combine(root, "telemetry");
        var attempt = Guid.NewGuid().ToString();
        using var events = new RecordingHandler(_ => Json("{\"ok\":true}"));
        using (var telemetry = new UpdateTelemetry(trust, events, stateDirectory: state))
        {
            Check(!telemetry.Queue("check", "2.8.1"), "Telemetry remains inactive until the update page records its default");
            await telemetry.FlushAsync();
            Check(events.Requests.Count == 0 && !Directory.Exists(state), "Opt-out does not create identifier or send requests");
            telemetry.Configure(true);
            var installation = telemetry.ReadSettings()!.InstallationId;
            telemetry.Configure(true);
            Check(telemetry.ReadSettings()!.InstallationId == installation, "Opt-in identifier persists");
            Check(!telemetry.Queue("failed", "2.8.1", errorCode: "password=secret") && !telemetry.Queue("check", "2.8.1", source: "https://private") &&
                !telemetry.Queue("check", "2.8.1", attemptId: "bad") && !telemetry.Queue("unknown", "2.8.1"), "Unstructured or invalid event fields never enter outbox");
            foreach (var source in new[] { "author", "github", "offline" })
                Check(telemetry.Queue("verified", "2.8.1", "2.8.2", attemptId: attempt, source: source), "Source event queued: " + source);
            await telemetry.FlushAsync();
            Check(events.Requests.Count == 3 && Directory.GetFiles(state, "*.json").Length == 1, "Acknowledged events removed; settings retained");
            foreach (var request in events.Requests)
            {
                using var doc = JsonDocument.Parse(request.Body!);
                var evt = doc.RootElement;
                Check(request.Method == "POST" && request.Url == UpdatePackage.AuthorEventsUri(trust.AuthorBaseUrl).AbsoluteUri &&
                    evt.GetProperty("installationId").GetString() == installation && evt.GetProperty("attemptId").GetString() == attempt &&
                    evt.EnumerateObject().Select(x => x.Name).Order().SequenceEqual(new[] { "eventId", "installationId", "attemptId", "stage", "currentVersion", "targetVersion", "errorCode", "source" }.Order()), "Event JSON contains only contract fields at fixed endpoint");
            }
            Check(Enumerable.Range(0, 100).All(_ => telemetry.Queue("check", "2.8.1")), "Outbox accepts 100 valid events");
            Check(!telemetry.Queue("check", "2.8.1") && Directory.GetFiles(state, "*.json").Length == 101, "Outbox has hard 100-event limit plus settings");
            telemetry.Configure(false); await telemetry.FlushAsync();
            Check(Directory.GetFiles(state).Length == 1 && telemetry.ReadSettings() is { Enabled: false, InstallationId: var retainedId } && retainedId == installation && events.Requests.Count == 3,
                "Opt-out clears pending events, persists disabled choice and retains installation ID");
            using (var restarted = new UpdateTelemetry(trust, events, stateDirectory: state))
            {
                Check(restarted.ReadSettings() is { Enabled: false, InstallationId: var restartId } && restartId == installation && !restarted.Queue("check", "2.8.1"),
                    "Opt-out remains disabled after restart");
                await restarted.FlushAsync();
                Check(events.Requests.Count == 3, "Disabled telemetry sends no queued events after restart");
                restarted.Configure(true);
                Check(restarted.ReadSettings() is { Enabled: true, InstallationId: var reenabledId } && reenabledId == installation,
                    "Re-enabling reuses the original installation ID");
            }
        }
        var defaultState = Path.Combine(root, "telemetry-default");
        string defaultId;
        using (var firstOpen = new UpdateTelemetry(trust, stateDirectory: defaultState))
        {
            Check(firstOpen.ReadSettings() is null, "Unvisited installation has no telemetry preference");
            var settings = firstOpen.EnsureDefaultEnabled();
            Check(settings is null, "First update-page visit keeps telemetry opt-in off");
            firstOpen.Configure(true);
            defaultId = firstOpen.ReadSettings()!.InstallationId;
        }
        using (var appUpgrade = new UpdateTelemetry(trust, stateDirectory: defaultState))
        {
            var settings = appUpgrade.EnsureDefaultEnabled();
            Check(settings is { Enabled: true } && settings.InstallationId == defaultId,
                "Application upgrade preserves the saved default and installation ID");
        }
        var optedOutUpgradeState = Path.Combine(root, "telemetry-optout-upgrade");
        string optedOutUpgradeId;
        using (var beforeUpgrade = new UpdateTelemetry(trust, stateDirectory: optedOutUpgradeState))
        {
            beforeUpgrade.Configure(false);
            optedOutUpgradeId = beforeUpgrade.ReadSettings()!.InstallationId;
        }
        using (var afterUpgrade = new UpdateTelemetry(trust, stateDirectory: optedOutUpgradeState))
        {
            Check(afterUpgrade.EnsureDefaultEnabled() is { Enabled: false, InstallationId: var upgradeId } && upgradeId == optedOutUpgradeId,
                "Application upgrade preserves explicit opt-out and installation ID");
        }
        var retryState = Path.Combine(root, "telemetry-retry");
        using var failing = new RecordingHandler(_ => Json("{}", HttpStatusCode.ServiceUnavailable));
        using (var telemetry = new UpdateTelemetry(trust, failing, stateDirectory: retryState))
        {
            telemetry.Configure(true); telemetry.Queue("failed", "2.8.1", "2.8.2", "INSTALL_FAILED", attempt, "github");
            await telemetry.FlushAsync(); await telemetry.FlushAsync();
            Check(failing.Requests.Count == 2 && failing.Requests[0].Body == failing.Requests[1].Body, "Failed telemetry preserves same eventId for idempotent retry");
        }
        var slowState = Path.Combine(root, "telemetry-timeout");
        using (var telemetry = new UpdateTelemetry(trust, new StalledEventHandler(), stateDirectory: slowState))
        {
            telemetry.Configure(true); telemetry.Queue("check", "2.8.1"); telemetry.Queue("check", "2.8.1");
            var elapsed = Stopwatch.StartNew();
            await telemetry.FlushAsync();
            Check(elapsed.Elapsed < TimeSpan.FromSeconds(7) && Directory.GetFiles(slowState, "*.json").Length == 3,
                "Stalled reporting has one bounded deadline and retains pending events");
            File.WriteAllText(Path.Combine(slowState, "settings.json"), new string('x', 4097));
            Check(!telemetry.Queue("check", "2.8.1"), "Corrupt or oversized consent fails closed without blocking updates");
        }
        var elevatedState = Path.Combine(root, "telemetry-uac");
        string otherInstallation;
        using (var other = new UpdateTelemetry(trust, stateDirectory: elevatedState))
        { other.Configure(true); otherInstallation = other.ReadSettings()!.InstallationId; }
        var passedInstallation = Guid.NewGuid().ToString();
        using var elevatedEvents = new RecordingHandler(_ => Json("{}"));
        using (var elevated = new UpdateTelemetry(trust, elevatedEvents, passedInstallation, elevatedState))
        {
            elevated.Queue("installing", "2.8.1", "2.8.2", attemptId: attempt, source: "github");
            await elevated.FlushAsync();
            Check(elevatedEvents.Requests.Single().Body!.Contains(passedInstallation) && !elevatedEvents.Requests.Single().Body!.Contains(otherInstallation), "UAC uses initiating user's identifier, not administrator's");
        }
        var invocation = UpdateInvocation.Parse(["--install", root, "--installation-id", passedInstallation, "--attempt-id", attempt]);
        Check(invocation.InstallationId == passedInstallation && invocation.AttemptId == attempt, "Six-argument updater invocation retains installation and attempt IDs");
        invocation = UpdateInvocation.Parse(["--install", root, "--installation-id", passedInstallation, "--attempt-id", attempt, "--source", "github"]);
        Check(invocation.Source == "github" && UpdateInvocation.Parse(["--recover", "--installation-id", passedInstallation]).Recover, "Source and recovery consent survive UAC arguments");
        await Reject(() => { UpdateInvocation.Parse(["--install", root, "--installation-id", "../../escape"]); return Task.CompletedTask; }, "Invalid installation identifier rejected before paths");
    }
}

sealed class RecordingHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
{
    public List<(string Method, string Url, string? Body)> Requests { get; } = [];
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Requests.Add((request.Method.Method, request.RequestUri!.AbsoluteUri, request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken)));
        return respond(request);
    }
}

sealed class StalledEventHandler : HttpMessageHandler
{
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        await Task.Delay(Timeout.Infinite, cancellationToken);
        return new(HttpStatusCode.OK);
    }
}
