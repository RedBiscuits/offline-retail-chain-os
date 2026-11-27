import { describe, expect, it } from 'vitest';
import { Permission, resolvePermissions } from '../../src/auth/permissions.js';

describe('resolvePermissions', () => {
  it('grants every permission to the admin role', () => {
    expect(resolvePermissions(['admin'], [])).toEqual(
      new Set([
        Permission.BULK_INVITATIONS_CREATE,
        Permission.BULK_INVITATIONS_READ,
        Permission.INVITATIONS_REVOKE,
      ]),
    );
  });

  it('grants nothing to unknown roles', () => {
    expect(resolvePermissions(['member', 'Admin', 'viewer'], []).size).toBe(0);
  });

  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])(
    'does not resolve prototype property %j as a role',
    (role) => {
      expect(resolvePermissions([role], []).size).toBe(0);
    },
  );

  it('grants individual permissions from matching OAuth scopes', () => {
    expect(
      resolvePermissions([], ['openid', 'invitations:revoke', 'profile']),
    ).toEqual(new Set([Permission.INVITATIONS_REVOKE]));
  });

  it('ignores scopes that are not known permissions', () => {
    expect(
      resolvePermissions([], ['invitations:*', 'invitations:bulk', 'admin'])
        .size,
    ).toBe(0);
  });

  it('merges roles and scopes without duplicates', () => {
    const granted = resolvePermissions(['admin'], ['invitations:revoke']);
    expect(granted.size).toBe(3);
  });
});
