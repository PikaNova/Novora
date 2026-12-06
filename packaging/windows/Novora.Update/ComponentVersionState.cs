using System.Text.Json;

namespace Novora.Update;

/// <summary>
/// The installed Web/API pointers belong to the business layer. They are kept
/// beside, but never merged into, the updater transaction journal.
/// </summary>
public sealed record ComponentVersion(string Version, string Directory);

public sealed record ComponentVersionState(ComponentVersion Web, ComponentVersion Api)
{
    public static string PathFor(string root) => Path.Combine(root, "updater", "components.json");

    public static ComponentVersionState Read(string root)
    {
        var path = PathFor(root);
        if (!File.Exists(path))
        {
            var legacy = UpdateEngine.ReadActive(root);
            return new(new(legacy.Version, legacy.Directory), new(legacy.Version, legacy.Directory));
        }

        var state = JsonSerializer.Deserialize<ComponentVersionState>(File.ReadAllText(path), UpdatePackage.Json)
            ?? throw new InvalidDataException("业务组件版本状态为空。");
        Validate(state.Web, UpdatePackage.WebPayload);
        Validate(state.Api, UpdatePackage.ApiPayload);
        return state;
    }

    public void Write(string root)
    {
        Validate(Web, UpdatePackage.WebPayload);
        Validate(Api, UpdatePackage.ApiPayload);
        UpdatePackage.WriteAtomic(PathFor(root), this);
    }

    private static void Validate(ComponentVersion component, string name)
    {
        UpdatePackage.ParseVersion(component.Version);
        var directory = component.Directory.Replace('\\', '/');
        var legacy = $"versions/{component.Version}";
        var current = $"versions/{name}/{component.Version}";
        if (directory is not "." && directory != legacy && directory != current)
            throw new InvalidDataException($"{name} 组件版本目录无效。");
    }
}
