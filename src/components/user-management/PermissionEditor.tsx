import { PERMISSION_CATALOG, PERMISSION_GROUPS } from '../../shared/permissionCatalog';
import type { RoleModule, RoleLevel } from '../../constants/permissions';

export default function PermissionEditor({
  permissions,
  onChange,
  canGrantLevel,
  disabled = false,
}: {
  permissions: string[];
  onChange: (permissions: string[]) => void;
  canGrantLevel: (module: RoleModule, level: RoleLevel) => boolean;
  disabled?: boolean;
}) {
  return (
    <details className="user-management__role-detail">
      <summary>逐项编辑权限（{permissions.length} 项已选）</summary>
      <div className="user-management__role-groups">
        {PERMISSION_GROUPS.map((group) => (
          <section key={group.prefix}>
            <b>{group.label}</b>
            <ul>
              {PERMISSION_CATALOG.filter((entry) => entry.id.startsWith(group.prefix)).map((entry) => {
                const allowed = canGrantLevel(
                  { id: entry.id, label: entry.label, read: [entry.id], manage: [] },
                  'read',
                );
                return (
                  <li key={entry.id}>
                    <label>
                      <input
                        type="checkbox"
                        checked={permissions.includes(entry.id)}
                        disabled={disabled || !allowed}
                        onChange={(event) =>
                          onChange(
                            event.target.checked
                              ? [...new Set([...permissions, entry.id])]
                              : permissions.filter((permission) => permission !== entry.id),
                          )
                        }
                      />{' '}
                      {entry.label}
                      {entry.scope === 'all' ? '（仅全校范围）' : ''}
                    </label>
                    <span>{entry.description}</span>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </details>
  );
}
