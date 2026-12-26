import {
  PERMISSION_GROUPS as catalogGroups,
  PERMISSION_META as catalogMeta,
  ROLE_MODULES as catalogModules,
} from '../shared/permissionCatalog';

export type RoleLevel = 'none' | 'read' | 'manage';

export type RoleModule = {
  id: string;
  label: string;
  read: string[];
  manage: string[];
};

export const ROLE_MODULES = catalogModules as RoleModule[];
export const PERMISSION_GROUPS = catalogGroups;
export const PERMISSION_META = catalogMeta;

export const moduleLevel = (permissions: readonly string[], module: RoleModule): RoleLevel =>
  (permissions.includes('*') && module.manage.length > 0) || module.manage.some((item) => permissions.includes(item))
    ? 'manage'
    : permissions.includes('*') || module.read.some((item) => permissions.includes(item))
      ? 'read'
      : 'none';

export const permissionMeta = (permission: string) =>
  PERMISSION_META[permission as keyof typeof PERMISSION_META] ?? {
    label: permission,
    description: '自定义系统权限。',
  };
