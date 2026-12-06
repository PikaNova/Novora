using System.Text.Json;

static void Check(bool condition, string name)
{
    if (!condition) throw new Exception("FAIL: " + name);
    Console.WriteLine("PASS: " + name);
}

var root = Path.Combine(Path.GetTempPath(), "novora-launcher-state-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(root);
try
{
    var state = Path.Combine(root, "windows-initialized.json");
    Check(!LauncherState.IsCompleted(state), "Missing state is not initialized");
    File.WriteAllText(state, "{\"completed\":false}");
    Check(!LauncherState.IsCompleted(state), "completed=false remains in retry flow");
    File.WriteAllText(state, "{\"completed\":true}");
    Check(LauncherState.IsCompleted(state), "completed=true is initialized");
    File.WriteAllText(Path.Combine(root, "build-info.json"), "{\"productVersion\":\"2.8.4\"}");
    Check(LauncherState.ResolveVersion(root) == "2.8.4", "Build version is passed to initialization");
    File.Delete(Path.Combine(root, "build-info.json"));
    File.WriteAllText(Path.Combine(root, "package.json"), "{\"version\":\"2.8.5\"}");
    Check(LauncherState.ResolveVersion(root) == "2.8.5", "Source-tree package version is the fallback");
    using var failed = JsonDocument.Parse("{\"ok\":false}");
    using var succeeded = JsonDocument.Parse("{\"ok\":true}");
    Check(!LauncherState.IsSuccessfulResult(failed.RootElement), "Failed result remains retryable");
    Check(LauncherState.IsSuccessfulResult(succeeded.RootElement), "Successful result is accepted");
}
finally { Directory.Delete(root, true); }
