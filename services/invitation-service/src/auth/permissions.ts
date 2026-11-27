export enum Permission {
  BULK_INVITATIONS_CREATE = 'invitations:bulk:create',
  BULK_INVITATIONS_READ = 'invitations:bulk:read',
  INVITATIONS_REVOKE = 'invitations:revoke',
}

/** Permissions granted by each role found in the token's roles claim. */
export const ROLE_PERMISSIONS: Readonly<Record<string, readonly Permission[]>> =
  {
    admin: Object.values(Permission),
  };

const KNOWN_PERMISSIONS = new Set<string>(Object.values(Permission));

/**
 * Effective permissions = permissions of every known role, plus any OAuth
 * scopes that name a permission directly (for service-to-service clients).
 * Unknown roles and scopes grant nothing.
 */
export function resolvePermissions(
  roles: readonly string[],
  scopes: readonly string[],
): ReadonlySet<Permission> {
  const granted = new Set<Permission>();
  for (const role of roles) {
    // Own-property check: a role named "constructor" must not hit the prototype.
    if (Object.hasOwn(ROLE_PERMISSIONS, role)) {
      for (const permission of ROLE_PERMISSIONS[role] ?? []) {
        granted.add(permission);
      }
    }
  }
  for (const scope of scopes) {
    if (KNOWN_PERMISSIONS.has(scope)) {
      granted.add(scope as Permission);
    }
  }
  return granted;
}
