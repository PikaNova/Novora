namespace Novora.ControlCenter;

internal static class RefreshIntervalPolicy
{
    public static TimeSpan Get(string page, bool healthy, int consecutiveUnhealthyRefreshes)
    {
        if (!healthy)
        {
            var failures = Math.Clamp(consecutiveUnhealthyRefreshes, 1, 4);
            return TimeSpan.FromSeconds(failures switch { 1 => 5, 2 => 10, 3 => 20, _ => 30 });
        }

        return page switch
        {
            "overview" => TimeSpan.FromSeconds(10),
            "logs" or "backups" => TimeSpan.FromSeconds(30),
            _ => TimeSpan.FromSeconds(60)
        };
    }
}
