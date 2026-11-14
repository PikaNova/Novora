# Device Authentication and Scope Rules

## Device enrollment

The normal administrator flow is direct binding from the device status panel: an administrator with `device.bind` selects an authorized class and registers the current device without entering a code. Pairing codes are an optional administrator-controlled switch and expiry (1–1440 minutes) in **Settings → Exams and scheduling**; settings apply to newly generated codes. When enabled, an administrator creates six-digit numeric, single-use codes for selected classes in **Class management**, one code per class and up to 100 per batch. Current status is refreshed while that page is open. Code digits are shown only in the creation response and are never persisted in the database; leaving the page means they cannot be viewed again. Enter it on the classroom device using the on-screen numeric keypad (pasting is also supported); the server returns a device credential once and stores only its hash. Disabling the setting immediately prevents issuance and consumption of all outstanding codes and restores direct class selection on the classroom device. That flow returns only grade/class names and IDs, then binds the chosen class; replacing an existing device requires an authorized administrator in device management; anonymous replacement flags are rejected. The flag is preserved across stale exam snapshot writes.

The device credential is required for heartbeat, command polling and acknowledgement, and plugin viewer heartbeat. Re-run managed device setup to rotate a credential. Revoking a device clears its credential. Existing devices from before this schema change have no credential and must be enrolled again; instance IDs are not migrated into credentials.

If a credential is lost, revoke or set up the device again from an authorized administrator account. Do not copy credentials between devices.

## Database migration and backups

The exams schema version is 12. Runtime initialization applies migrations automatically; `migrations/0011_device_credentials.sql` adds device credentials, `migrations/0012_shared_api_rate_limits.sql` adds shared API rate-limit storage, and `migrations/0013_device_pairing_status.sql` adds non-secret status IDs and explicit invalidation (number 0010 is already assigned to runtime logs).

API rate limits use atomic PostgreSQL counters keyed by hashes of the existing bearer-token or IP source keys. Authenticated traffic shares a wider IP ceiling as well as its per-token limit, so changing a caller-controlled identifier or bearer string does not reset every limit. All serverless instances share the same fixed-window counts. Expired source buckets are removed in bounded batches; if the database is unavailable, rate-limited endpoints fail closed rather than falling back to per-instance memory.

The shared IP ceiling for bearer requests is 100 times the per-token budget, allowing multiple classroom devices behind the same school gateway. Device pairing and guest login use the stricter IP-only budget regardless of supplied bearer strings. Forwarded client IP headers must be overwritten by the deployment's trusted ingress proxy; a directly reachable backend must not accept caller-supplied forwarded IPs as trusted identities.

Backups retain device credential hashes with their device records. Pairing codes and pending device commands are not backed up and are cleared on restore. Consequently, restored devices keep their identity while unconsumed pairing codes must be issued again.

## Scope semantics

A class grant can read its parent grade as context, but does not grant grade-wide management. Grade-level writes and delegation require an explicit grant for that grade or an all-school scope. Class-level changes remain limited to the granted class.

## Classroom snapshot reads

`GET /api/exams?action=classroom-snapshot&instanceId=...` requires the classroom device credential. The server resolves the grade and class from the credential's current database binding; client-supplied class parameters cannot widen it. Revoked, unbound, and management devices are rejected. Responses contain only the bound class structure, matching exams and subjects, its weekly plans, and applicable design rules. Administrative metadata and batch presets are excluded.

Bootstrap without a device credential returns an empty snapshot with an initialization indicator, so pairing remains available without disclosing school schedules. Full snapshot reads require a user session; classroom device credentials and device guest sessions receive the same class projection on the ordinary snapshot endpoint. Administrator sessions require `major.read`; accounts with restricted scopes receive only their authorized grades and classes and matching exam data. Accounts with `*` or an all-school scope retain full snapshots. Snapshot responses use private caching, and classroom reads bypass the full snapshot cache and ETag fallback.

Deployment note: previously published public versioned snapshot URLs may remain in an existing CDN cache until purged or expired. Purge those entries when deploying this access change. Older clients that read snapshots anonymously need the updated frontend.

Validation: projection and client cache isolation are covered by unit tests. Local PostgreSQL integration tests cover forged class parameters, anonymous reads, revoked devices, device credential checks, scoped announcement management, administrator recovery, and transactional backup restoration. Backup restoration checks include retaining the saved device credential hash and clearing unconsumed pairing codes. Recovery and backup fixtures reset their own test state so the disposable database can be reused with a new temporary administrator password.

Rate-limit validation: the PostgreSQL integration suite verifies that concurrent requests share exactly one budget and that changing bearer strings cannot reset the shared source-IP ceiling. Pairing-related validation for this update passed 32/32 PostgreSQL cases plus 1/1 migration test; each production environment must still point all API instances at the same PostgreSQL database for the shared limit to apply.
