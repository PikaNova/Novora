namespace Novora.Update;

/// <summary>
/// Validated Web/API target set. The maintenance host must build this plan before
/// downloading, stopping the service, or replacing either component.
/// </summary>
public sealed record ComponentUpdatePlan(
    ReleaseManifest? Web,
    ReleaseManifest? Api,
    string CurrentWebVersion,
    string CurrentApiVersion,
    string TargetWebVersion,
    string TargetApiVersion)
{
    public bool IsCombined => Web is not null && Api is not null;

    public static ComponentUpdatePlan Create(
        ReleaseManifest? web,
        ReleaseManifest? api,
        string currentWebVersion,
        string currentApiVersion)
    {
        if (web is null && api is null) throw new InvalidDataException("组件更新计划不能为空。");
        var currentWeb = UpdatePackage.ParseVersion(currentWebVersion);
        var currentApi = UpdatePackage.ParseVersion(currentApiVersion);
        ValidateTarget(web, UpdatePackage.WebPayload, currentWeb);
        ValidateTarget(api, UpdatePackage.ApiPayload, currentApi);

        var targetWeb = web?.Version ?? currentWebVersion;
        var targetApi = api?.Version ?? currentApiVersion;
        if (web is not null && !UpdatePackage.RequirementsSatisfied(web, targetWeb, targetApi))
            throw new InvalidDataException("Web 组件与目标 API 版本不兼容。");
        if (api is not null && !UpdatePackage.RequirementsSatisfied(api, targetWeb, targetApi))
            throw new InvalidDataException("API 组件与目标 Web 版本不兼容。");
        return new(web, api, currentWebVersion, currentApiVersion, targetWeb, targetApi);
    }

    private static void ValidateTarget(ReleaseManifest? manifest, string expectedPayload, Version current)
    {
        if (manifest is null) return;
        if (manifest.PayloadType != expectedPayload)
            throw new InvalidDataException($"组件更新计划需要 {expectedPayload} payload。");
        if (UpdatePackage.ParseVersion(manifest.Version) <= current)
            throw new InvalidDataException($"{expectedPayload} 组件目标版本必须高于当前版本。");
        if (expectedPayload == UpdatePackage.WebPayload && !UpdatePackage.SupportsWebUpdate(manifest, current.ToString(3)))
            throw new InvalidDataException("Web 组件不满足更新器兼容要求。");
        if (expectedPayload == UpdatePackage.ApiPayload && !UpdatePackage.SupportsApiUpdate(manifest, current.ToString(3)))
            throw new InvalidDataException("API 组件不满足更新器兼容要求。");
    }
}
