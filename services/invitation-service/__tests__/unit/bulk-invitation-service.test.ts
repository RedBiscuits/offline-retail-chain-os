import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { IMessageBroker } from '../../src/messaging/message-broker.interface.js';
import { BulkInvitationService } from '../../src/services/BulkInvitationService.js';
import { InMemoryBulkInvitationJobStore } from '../../src/storage/bulk-invitation-job-store.js';
import {
  BulkInvitationJobStatus,
  type BulkInvitationBatchMessage,
} from '../../src/types/bulk-invitation.types.js';
import type { CreateInvitationInput } from '../../src/types/invitation.types.js';
import {
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from '../../src/utils/errors.js';

type PublishFn = IMessageBroker['publish'];

function invitations(count: number): CreateInvitationInput[] {
  return Array.from({ length: count }, (_, i) => ({
    recipient: { email: `user${i}@example.com` },
    metadata: {
      inviterId: 'admin',
      inviterName: 'Admin',
      organizationId: 'org',
      role: 'Member',
    },
  }));
}

describe('BulkInvitationService', () => {
  let jobStore: InMemoryBulkInvitationJobStore;
  let publish: Mock<PublishFn>;
  let service: BulkInvitationService;

  const publishedMessages = (): BulkInvitationBatchMessage[] =>
    publish.mock.calls.map(
      ([, body]) => JSON.parse(body.toString()) as BulkInvitationBatchMessage,
    );

  beforeEach(() => {
    jobStore = new InMemoryBulkInvitationJobStore();
    publish = vi.fn<PublishFn>().mockResolvedValue(undefined);
    const broker: IMessageBroker = {
      publish,
      consume: vi.fn<IMessageBroker['consume']>(),
      close: vi.fn<IMessageBroker['close']>(),
    };
    service = new BulkInvitationService(jobStore, broker, 'bulk-invitations', {
      maxInvitations: 5000,
      batchSize: 50,
    });
  });

  describe('submission validation', () => {
    it.each([
      ['null body', null],
      ['array body', []],
      ['missing invitations', {}],
      ['non-array invitations', { invitations: 'nope' }],
    ])('rejects %s', async (_label, body) => {
      await expect(service.submit(body, 'admin-user')).rejects.toThrow(
        'Request body must include an "invitations" array',
      );
      expect(publish).not.toHaveBeenCalled();
    });

    it('rejects an empty submission', async () => {
      await expect(
        service.submit({ invitations: [] }, 'admin-user'),
      ).rejects.toThrow('at least one invitation');
    });

    it('rejects more than 5000 invitations', async () => {
      const error = await service
        .submit({ invitations: invitations(5001) }, 'admin-user')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).message).toBe(
        'A bulk submission may contain at most 5000 invitations (received 5001)',
      );
      expect(publish).not.toHaveBeenCalled();
    });

    it('rejects malformed items and reports their indices', async () => {
      const items: unknown[] = invitations(4);
      items[1] = 'not-an-object';
      items[3] = { recipient: { email: 'a@b.c' } };

      const error = await service
        .submit({ invitations: items }, 'admin-user')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).details).toEqual({
        invalidIndices: [1, 3],
      });
      expect(publish).not.toHaveBeenCalled();
    });

    it('caps the number of reported invalid indices', async () => {
      const items: unknown[] = Array.from({ length: 30 }, () => null);

      const error = (await service
        .submit({ invitations: items }, 'admin-user')
        .catch((e: unknown) => e)) as ValidationError;

      expect(error.message).toContain('30 invitation(s) are malformed');
      expect(
        (error.details as { invalidIndices: number[] }).invalidIndices,
      ).toHaveLength(20);
    });
  });

  describe('batching & publishing', () => {
    it('splits a submission into batches of 50 with correct offsets', async () => {
      const job = await service.submit(
        { invitations: invitations(120) },
        'admin-user',
      );

      expect(job).toMatchObject({
        status: BulkInvitationJobStatus.QUEUED,
        totalItems: 120,
        batchSize: 50,
        totalBatches: 3,
        processedItems: 0,
      });
      expect(job.id).toMatch(/^blk_/);

      const messages = publishedMessages();
      expect(
        messages.map((m) => [
          m.batchIndex,
          m.startIndex,
          m.items.length,
          m.totalBatches,
        ]),
      ).toEqual([
        [0, 0, 50, 3],
        [1, 50, 50, 3],
        [2, 100, 20, 3],
      ]);
      expect(
        messages.every((m) => m.bulkId === job.id && m.version === 1),
      ).toBe(true);
      expect(messages[2]?.items[0]?.recipient.email).toBe(
        'user100@example.com',
      );

      for (const [index, call] of publish.mock.calls.entries()) {
        expect(call[0]).toBe('bulk-invitations');
        expect(call[2]).toEqual({ messageId: `${job.id}:${index}` });
      }
    });

    it('accepts exactly 5000 invitations as 100 batches', async () => {
      const job = await service.submit(
        { invitations: invitations(5000) },
        'admin-user',
      );

      expect(job.totalBatches).toBe(100);
      expect(publish).toHaveBeenCalledTimes(100);
      expect(publishedMessages().every((m) => m.items.length === 50)).toBe(
        true,
      );
    });

    it('persists the job before publishing so consumers can find it', async () => {
      publish.mockImplementation(async (_queue, body) => {
        const { bulkId } = JSON.parse(
          body.toString(),
        ) as BulkInvitationBatchMessage;
        expect(await jobStore.findById(bulkId)).not.toBeNull();
      });

      await service.submit({ invitations: invitations(60) }, 'admin-user');
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it('marks the job FAILED and returns 503 when a batch cannot be published', async () => {
      publish
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('channel closed'));

      const error = await service
        .submit({ invitations: invitations(120) }, 'admin-user')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ServiceUnavailableError);
      expect((error as ServiceUnavailableError).statusCode).toBe(503);
      // Stops at the first failure instead of publishing the rest.
      expect(publish).toHaveBeenCalledTimes(2);

      const bulkId = publishedMessages()[0]?.bulkId ?? '';
      const job = await service.getJob(bulkId);
      expect(job.status).toBe(BulkInvitationJobStatus.FAILED);
      expect(job.error).toBe('Failed to enqueue batch 2/3: channel closed');
    });
  });

  it('throws NotFoundError for an unknown job', async () => {
    await expect(service.getJob('blk_missing')).rejects.toThrow(NotFoundError);
  });
});
