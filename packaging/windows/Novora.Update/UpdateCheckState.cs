using System.Text.Json;

namespace Novora.Update;

public sealed record UpdateCheckState(bool Enabled = true, DateTimeOffset? LastAttempt = null, string? LastNotification = null);

public sealed class UpdateCheckStateStore
{
    private readonly string path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Novora", "update-check", "state.json");

    public UpdateCheckState Read() => File.Exists(path)
        ? JsonSerializer.Deserialize<UpdateCheckState>(UpdatePackage.ReadBounded(path, 16 * 1024), UpdatePackage.Json) ?? new()
        : new();

    public void Write(UpdateCheckState state) => UpdatePackage.WriteAtomic(path, state);
}
