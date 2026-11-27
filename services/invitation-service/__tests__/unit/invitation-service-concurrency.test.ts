import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { loadConfig } from '../../src/config/index.js';
import { EmailProviderFactory } from '../../src/providers/email/email-factory.js';
import { TwilioSmsFacade } from '../../src/providers/sms/twilio.facade.js';
import { WhatsAppCloudFacade } from '../../src/providers/whatsapp/whatsapp-cloud.facade.js';
import type { IInvitationReminderScheduler } from '../../src/scheduler/invitation-reminder.service.js';
import { AuditService } from '../../src/services/AuditService.js';
import { InvitationService } from '../../src/services/InvitationService.js';
import { TemplateService } from '../../src/services/TemplateService.js';
import { InMemoryInvitationStore } from '../../src/storage/invitation-store.js';
import {
  InvitationStatus,
  type CreateInvitationInput,
} from '../../src/types/invitation.types.js';
import { ConflictError } from '../../src/utils/errors.js';
import { Gate } from '../helpers/sync.js';

const input: CreateInvitationInput = {
  recipient: { email: 'email@example.com', fcmToken: 'device-1' },
  metadata: {
    inviterId: 'u1',
    inviterName: 'Lead',
    organizationId: 'org',
    role: 'Dev',
  },
};

describe('InvitationService under concurrent modifications', () => {
  const config = loadConfig(); // maxResendAttempts = 3
  let store: InMemoryInvitationStore;
  let emailGate: Gate;
  let emailSucceeds: boolean;
  let reminders: {
    scheduleReminder: Mock<IInvitationReminderScheduler['scheduleReminder']>;
    cancelReminder: Mock<IInvitationReminderScheduler['cancelReminder']>;
  };
  let service: InvitationService;

  beforeEach(() => {
    store = new InMemoryInvitationStore();
    emailGate = new Gate();
    emailGate.open(); // only armed by tests that need to pause a dispatch
    emailSucceeds = true;
    const emailFactory = new EmailProviderFactory();
    // Email provider that can be held mid-dispatch to force an interleaving.
    emailFactory.register('sendgrid', {
      providerName: 'gated',
      send: async () => {
        await emailGate.pass();
        return {
          success: emailSucceeds,
          messageId: emailSucceeds ? 'msg' : '',
          provider: 'gated',
          channel: 'EMAIL',
          timestamp: Date.now(),
          ...(emailSucceeds ? {} : { error: 'smtp down' }),
        };
      },
    });
    reminders = {
      scheduleReminder:
        vi.fn<IInvitationReminderScheduler['scheduleReminder']>(),
      cancelReminder: vi.fn<IInvitationReminderScheduler['cancelReminder']>(),
    };
    service = new InvitationService(
      store,
      emailFactory,
      new TwilioSmsFacade(),
      new WhatsAppCloudFacade(),
      new TemplateService(),
      new AuditService(store),
      config,
      reminders,
    );
  });

  /** Holds the next dispatch inside the email provider until the returned release is called. */
  function pauseNextDispatch(): {
    reached: Promise<void>;
    release: () => void;
  } {
    emailGate = new Gate();
    return {
      reached: emailGate.waitForWaiting(1),
      release: () => emailGate.open(),
    };
  }

  async function settle<T>(
    promises: Promise<T>[],
  ): Promise<{ ok: T[]; conflicts: ConflictError[] }> {
    const results = await Promise.allSettled(promises);
    const ok: T[] = [];
    const conflicts: ConflictError[] = [];
    for (const result of results) {
      if (result.status === 'fulfilled') ok.push(result.value);
      else if (result.reason instanceof ConflictError)
        conflicts.push(result.reason);
      else throw result.reason;
    }
    return { ok, conflicts };
  }

  describe('rapid resends by an admin', () => {
    it('never exceed the resend limit, however many run at once', async () => {
      const created = await service.createAndSend(input);

      const { ok, conflicts } = await settle(
        Array.from({ length: 10 }, () => service.resend(created.id)),
      );

      expect(ok).toHaveLength(3);
      expect(conflicts).toHaveLength(7);
      const stored = await service.getById(created.id);
      expect(stored.resendCount).toBe(3);
    });

    it('count every resend (no lost increments)', async () => {
      const created = await service.createAndSend(input);

      await Promise.all([
        service.resend(created.id),
        service.resend(created.id),
      ]);

      expect((await service.getById(created.id)).resendCount).toBe(2);
    });
  });

  describe('recipient accepts while an admin acts', () => {
    it('a resend finishing after the acceptance does not revert it to SENT', async () => {
      const created = await service.createAndSend(input);
      const dispatch = pauseNextDispatch();

      const resending = service.resend(created.id);
      await dispatch.reached; // resend is mid-dispatch
      const accepted = await service.accept(created.token);
      dispatch.release();
      const afterResend = await resending;

      expect(accepted.status).toBe(InvitationStatus.ACCEPTED);
      expect(afterResend.status).toBe(InvitationStatus.ACCEPTED);
      const stored = await service.getById(created.id);
      expect(stored).toMatchObject({
        status: InvitationStatus.ACCEPTED,
        resendCount: 1,
      });
      expect(stored.acceptedAt).toBeDefined();
    });

    it.each([
      ['accept called first', true],
      ['revoke called first', false],
    ])(
      'accept and revoke at the same moment: exactly one wins and the state matches it (%s)',
      async (_label, acceptFirst) => {
        const created = await service.createAndSend(input);

        const accept = service
          .accept(created.token)
          .then(() => 'accept' as const);
        const revoke = service
          .revoke(created.id, 'admin')
          .then(() => 'revoke' as const);
        const { ok: winners, conflicts } = await settle(
          acceptFirst ? [accept, revoke] : [revoke, accept],
        );

        expect(winners).toHaveLength(1);
        expect(conflicts).toHaveLength(1);
        const stored = await service.getById(created.id);
        const acceptWon = winners[0] === 'accept';
        // Whoever won, the stored state carries only the winner's changes.
        expect(stored.status).toBe(
          acceptWon ? InvitationStatus.ACCEPTED : InvitationStatus.REVOKED,
        );
        expect(
          acceptWon ? stored.revokedBy : stored.acceptedAt,
        ).toBeUndefined();
        expect(conflicts[0]?.message).toBe(
          acceptWon
            ? 'Cannot revoke an already accepted invitation'
            : 'Invitation has been revoked and cannot be accepted',
        );
      },
    );

    it('a double-clicked accept succeeds once and reports the second as a conflict', async () => {
      const created = await service.createAndSend(input);

      const { ok, conflicts } = await settle([
        service.accept(created.token),
        service.accept(created.token),
      ]);

      expect(ok).toHaveLength(1);
      expect(conflicts[0]?.message).toBe(
        'Invitation has already been accepted',
      );
      expect(reminders.cancelReminder).toHaveBeenCalledTimes(1);
    });

    it('an acceptance during the initial dispatch is kept (and no reminder is armed)', async () => {
      const dispatch = pauseNextDispatch();

      const creating = service.createAndSend(input);
      await dispatch.reached;
      const [pending] = await service.list();
      expect(pending?.status).toBe(InvitationStatus.PENDING);
      await service.accept(pending?.token ?? '');
      dispatch.release();
      const created = await creating;

      expect(created.status).toBe(InvitationStatus.ACCEPTED);
      expect((await service.getById(created.id)).status).toBe(
        InvitationStatus.ACCEPTED,
      );
      expect(reminders.scheduleReminder).toHaveBeenCalledWith(
        expect.objectContaining({ status: InvitationStatus.ACCEPTED }),
      );
    });
  });

  describe('admin revokes while a resend is in flight', () => {
    it('the revocation sticks and is not overwritten to SENT', async () => {
      const created = await service.createAndSend(input);
      const dispatch = pauseNextDispatch();

      const resending = service.resend(created.id);
      await dispatch.reached;
      await service.revoke(created.id, 'admin-2');
      dispatch.release();
      await resending;

      expect(await service.getById(created.id)).toMatchObject({
        status: InvitationStatus.REVOKED,
        revokedBy: 'admin-2',
      });
    });

    it('rapid repeated revocations are idempotent and keep the first actor', async () => {
      const created = await service.createAndSend(input);

      const results = await Promise.all([
        service.revoke(created.id, 'admin-a'),
        service.revoke(created.id, 'admin-b'),
        service.revoke(created.id, 'admin-c'),
      ]);

      expect(
        results.every((inv) => inv.status === InvitationStatus.REVOKED),
      ).toBe(true);
      const stored = await service.getById(created.id);
      expect(stored.revokedBy).toBe('admin-a');
      expect(stored.version).toBe(created.version + 1); // written exactly once
    });
  });

  describe('transition guards', () => {
    it('a successful resend moves a FAILED invitation to SENT', async () => {
      emailSucceeds = false;
      const created = await service.createAndSend(input);
      expect(created.status).toBe(InvitationStatus.FAILED);

      emailSucceeds = true;
      const resent = await service.resend(created.id);

      expect(resent.status).toBe(InvitationStatus.SENT);
    });

    it('a failed resend leaves the status alone but still counts the attempt', async () => {
      const created = await service.createAndSend(input);
      emailSucceeds = false;

      const resent = await service.resend(created.id);

      expect(resent).toMatchObject({
        status: InvitationStatus.SENT,
        resendCount: 1,
      });
    });

    it('rejects resending an expired invitation', async () => {
      const created = await service.createAndSend({
        ...input,
        expiryHours: -1,
      });

      await expect(service.resend(created.id)).rejects.toThrow(
        'Cannot resend an expired invitation',
      );
    });

    it('rejects accepting an invitation that expired but was never read as expired', async () => {
      const created = await service.createAndSend({
        ...input,
        expiryHours: -1,
      });
      expect((await store.findById(created.id))?.status).toBe(
        InvitationStatus.SENT,
      );

      await expect(service.accept(created.token)).rejects.toThrow(
        'Invitation has expired',
      );
    });

    it('reports a conflict when the state keeps changing underneath (retries exhausted)', async () => {
      const created = await service.createAndSend(input);
      const compareAndSet = vi
        .spyOn(store, 'compareAndSet')
        .mockResolvedValue(null);

      await expect(service.revoke(created.id, 'admin')).rejects.toThrow(
        'Invitation was modified concurrently; please retry',
      );
      expect(compareAndSet).toHaveBeenCalledTimes(5);
      expect(reminders.cancelReminder).not.toHaveBeenCalled();
    });

    it('re-validates after losing a race instead of blindly retrying', async () => {
      const created = await service.createAndSend(input);
      const realCompareAndSet = store.compareAndSet.bind(store);
      // The first revoke write loses to an acceptance that lands just before it.
      vi.spyOn(store, 'compareAndSet').mockImplementationOnce(
        async (version, next) => {
          const current = await store.findById(created.id);
          if (current) {
            await realCompareAndSet(current.version, {
              ...current,
              status: InvitationStatus.ACCEPTED,
              acceptedAt: Date.now(),
            });
          }
          return realCompareAndSet(version, next);
        },
      );

      await expect(service.revoke(created.id, 'admin')).rejects.toThrow(
        'Cannot revoke an already accepted invitation',
      );
      expect((await service.getById(created.id)).status).toBe(
        InvitationStatus.ACCEPTED,
      );
    });
  });
});
