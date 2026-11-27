import { beforeEach, describe, expect, it } from 'vitest';
import {
  InMemoryInvitationStore,
  type NewInvitation,
} from '../../src/storage/invitation-store.js';
import { InvitationStatus } from '../../src/types/invitation.types.js';

function newInvitation(overrides: Partial<NewInvitation> = {}): NewInvitation {
  return {
    id: 'inv_1',
    token: 'token-1',
    recipient: { email: 'a@b.c' },
    metadata: {
      inviterId: 'u',
      inviterName: 'U',
      organizationId: 'o',
      role: 'r',
    },
    channels: ['EMAIL'],
    status: InvitationStatus.SENT,
    resendCount: 0,
    createdAt: 1,
    updatedAt: 1,
    expiresAt: 2,
    ...overrides,
  };
}

describe('InMemoryInvitationStore', () => {
  let store: InMemoryInvitationStore;

  beforeEach(() => {
    store = new InMemoryInvitationStore();
  });

  describe('insert', () => {
    it('stores a new invitation at version 1', async () => {
      const stored = await store.insert(newInvitation());

      expect(stored.version).toBe(1);
      expect(await store.findById('inv_1')).toEqual(stored);
      expect(await store.findByToken('token-1')).toEqual(stored);
    });

    it('refuses to overwrite an existing id', async () => {
      await store.insert(newInvitation());
      await expect(
        store.insert(newInvitation({ token: 'other' })),
      ).rejects.toThrow('Invitation "inv_1" already exists');
    });

    it('refuses a token that is already in use', async () => {
      await store.insert(newInvitation());
      await expect(
        store.insert(newInvitation({ id: 'inv_2' })),
      ).rejects.toThrow('Invitation token already in use');
    });
  });

  describe('compareAndSet', () => {
    it('writes when the expected version matches and bumps the version', async () => {
      const stored = await store.insert(newInvitation());

      const saved = await store.compareAndSet(stored.version, {
        ...stored,
        status: InvitationStatus.ACCEPTED,
      });

      expect(saved).toMatchObject({
        status: InvitationStatus.ACCEPTED,
        version: 2,
      });
      expect(await store.findById('inv_1')).toEqual(saved);
    });

    it('rejects a write based on a stale version and keeps the newer state', async () => {
      const stored = await store.insert(newInvitation());
      await store.compareAndSet(stored.version, {
        ...stored,
        status: InvitationStatus.ACCEPTED,
      });

      const stale = await store.compareAndSet(stored.version, {
        ...stored,
        status: InvitationStatus.REVOKED,
      });

      expect(stale).toBeNull();
      expect((await store.findById('inv_1'))?.status).toBe(
        InvitationStatus.ACCEPTED,
      );
    });

    it('lets exactly one of several simultaneous writers on the same version win', async () => {
      const stored = await store.insert(newInvitation());

      const results = await Promise.all(
        [
          InvitationStatus.ACCEPTED,
          InvitationStatus.REVOKED,
          InvitationStatus.EXPIRED,
        ].map((status) =>
          store.compareAndSet(stored.version, { ...stored, status }),
        ),
      );

      expect(results.filter((r) => r !== null)).toHaveLength(1);
      expect((await store.findById('inv_1'))?.version).toBe(2);
    });

    it('returns null for an unknown invitation', async () => {
      const ghost = { ...newInvitation({ id: 'ghost' }), version: 1 };
      expect(await store.compareAndSet(1, ghost)).toBeNull();
    });

    it('does not allow changing the token', async () => {
      const stored = await store.insert(newInvitation());
      await expect(
        store.compareAndSet(stored.version, { ...stored, token: 'hijacked' }),
      ).rejects.toThrow('An invitation token cannot be changed');
      expect(await store.findByToken('hijacked')).toBeNull();
    });

    it('returns copies, so callers cannot mutate stored state', async () => {
      const stored = await store.insert(newInvitation());
      (stored as { status: InvitationStatus }).status =
        InvitationStatus.REVOKED;

      expect((await store.findById('inv_1'))?.status).toBe(
        InvitationStatus.SENT,
      );
    });
  });
});
