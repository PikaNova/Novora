# Device Authentication and Scope Rules

## Device enrollment

The normal administrator flow is direct binding from the device status panel: an administrator with `device.bind` selects an authorized class and registers the current device without entering a code. Pairing codes are an optional remote-deployment switch in that panel, useful when another person is operating the classroom device. When enabled, an administrator creates a single-use code for an existing class in their authorized scope; it expires after 10 minutes. Enter it on the classroom device; the server returns a device credential once and stores only its hash.

The device credential is required for heartbeat, command polling and acknowledgement, and plugin viewer heartbeat. Re-run managed device setup to rotate a credential. Revoking a device clears its credential. Existing devices from before this schema change have no credential and must be enrolled again; instance IDs are not migrated into credentials.

If a credential is lost, revoke or set up the device again from an authorized administrator account. Do not copy credentials between devices.

## Database migration and backups

The exams schema version is 10. Runtime initialization applies the migration automatically; `migrations/0011_device_credentials.sql` is the corresponding standalone SQL migration (number 0010 is already assigned to runtime logs).

Backups retain device credential hashes with their device records. Pairing codes and pending device commands are not backed up and are cleared on restore. Consequently, restored devices keep their identity while unconsumed pairing codes must be issued again.

## Scope semantics

A class grant can read its parent grade as context, but does not grant grade-wide management. Grade-level writes and delegation require an explicit grant for that grade or an all-school scope. Class-level changes remain limited to the granted class.

## Classroom snapshot reads

`GET /api/exams?action=classroom-snapshot&instanceId=...` requires the classroom device credential. The server resolves the grade and class from the credential's current database binding; client-supplied class parameters cannot widen it. Revoked, unbound, and management devices are rejected. Responses contain only the bound class structure, matching exams and subjects, its weekly plans, and applicable design rules. Administrative metadata and batch presets are excluded.

Bootstrap without a device credential returns an empty snapshot with an initialization indicator, so pairing remains available without disclosing school schedules. Full snapshot reads require a user session; classroom device credentials and device guest sessions receive the same class projection on the ordinary snapshot endpoint. Administrator sessions require `major.read`; accounts with restricted scopes receive only their authorized grades and classes and matching exam data. Accounts with `*` or an all-school scope retain full snapshots. Snapshot responses use private caching, and classroom reads bypass the full snapshot cache and ETag fallback.

Deployment note: previously published public versioned snapshot URLs may remain in an existing CDN cache until purged or expired. Purge those entries when deploying this access change. Older clients that read snapshots anonymously need the updated frontend.

Validation: projection and client cache isolation are covered by unit tests. Local PostgreSQL integration tests cover forged class parameters, anonymous reads, revoked devices, device credential checks, scoped announcement management, administrator recovery, and transactional backup restoration. Backup restoration checks include retaining the saved device credential hash and clearing unconsumed pairing codes. Recovery and backup fixtures reset their own test state so the disposable database can be reused with a new temporary administrator password.
