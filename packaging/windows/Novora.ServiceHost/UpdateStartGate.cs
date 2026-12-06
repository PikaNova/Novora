using System.Text.Json;
using Novora.Update;

namespace Novora.ServiceHost;

internal static class UpdateStartGate
{
    // The updater starts this service itself while state.json still reports these phases
    // (UpdateEngine.cs:99 verifies the new version, UpdateEngine.cs:148 verifies a recovery),
    // so they must stay startable or every update fails its own health check.
    private static bool IsUpdaterDrivenStart(string phase) => phase is "verifying" or "rolling-back";

    public static bool BlocksStart(string? phase) =>
        phase is not null && UpdateEngine.NeedsRecovery(phase) && !IsUpdaterDrivenStart(phase);

    public static UpdateState? ReadState(string path) => File.Exists(path)
        ? JsonSerializer.Deserialize<UpdateState>(File.ReadAllText(path), UpdatePackage.Json)
        : null;

    public static bool BlocksInstallRecovery(string recoveryPath, string journalPath)
    {
        if (!File.Exists(recoveryPath)) return false;
        try
        {
            // Recovery may start Novora only after rollback restored the complete
            // old tree, or during commit after the new tree is complete, and only
            // when that service was running before setup. Every other phase may
            // still have mixed files or a service that should remain stopped.
            using var recovery = JsonDocument.Parse(File.ReadAllText(recoveryPath));
            if (!recovery.RootElement.TryGetProperty("serviceWasRunning", out var serviceWasRunning) ||
                serviceWasRunning.ValueKind != JsonValueKind.True)
                return true;
            if (File.Exists(journalPath))
            {
                using var document = JsonDocument.Parse(File.ReadAllText(journalPath));
                var recoveryAttempt = recovery.RootElement.TryGetProperty("attemptId", out var recoveryId) && recoveryId.ValueKind == JsonValueKind.String
                    ? recoveryId.GetString()
                    : null;
                var journalAttempt = document.RootElement.TryGetProperty("attemptId", out var journalId) && journalId.ValueKind == JsonValueKind.String
                    ? journalId.GetString()
                    : null;
                if (recoveryAttempt is not null && string.Equals(recoveryAttempt, journalAttempt, StringComparison.Ordinal) &&
                    document.RootElement.TryGetProperty("phase", out var phase) && phase.ValueKind == JsonValueKind.String &&
                    phase.GetString() is "rollback-files-restored" or "commit-files-ready" or "completed" or "rolled-back")
                    return false;
            }
        }
        catch
        {
            // A corrupt or unreadable recovery record is a block, not permission
            // to start an unverified program tree.
        }
        return true;
    }
}
