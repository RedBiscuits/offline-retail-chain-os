import type { FastifyPluginAsync } from 'fastify';
import type { BulkInvitationService } from '../services/BulkInvitationService.js';
import { requireUser } from '../auth/auth.plugin.js';
import { Permission } from '../auth/permissions.js';
import { ServiceUnavailableError } from '../utils/errors.js';

export interface BulkInvitationRoutesOptions {
  /** `null` when no message broker is configured (bulk disabled). */
  readonly bulkInvitationService: BulkInvitationService | null;
  readonly maxInvitations: number;
}

// Generous per-invitation allowance (recipient + metadata + custom message).
const BYTES_PER_INVITATION = 2048;
const MIN_BODY_LIMIT = 1024 * 1024;

export const bulkInvitationRoutes: FastifyPluginAsync<
  BulkInvitationRoutesOptions
> = async (app, opts) => {
  const requireService = (): BulkInvitationService => {
    if (!opts.bulkInvitationService) {
      throw new ServiceUnavailableError(
        'Bulk invitations are unavailable: no message broker is configured (set RABBITMQ_URL)',
      );
    }
    return opts.bulkInvitationService;
  };

  // POST /api/v1/invitations/bulk - Queue a bulk submission (requires invitations:bulk:create)
  app.post<{ Body: unknown }>(
    '/',
    {
      onRequest: app.requirePermission(Permission.BULK_INVITATIONS_CREATE),
      bodyLimit: Math.max(
        MIN_BODY_LIMIT,
        opts.maxInvitations * BYTES_PER_INVITATION,
      ),
    },
    async (request, reply) => {
      const job = await requireService().submit(
        request.body,
        requireUser(request).subject,
      );
      return reply
        .status(202)
        .header('location', `${request.url.replace(/\/$/, '')}/${job.id}`)
        .send({
          data: job,
          message: 'Bulk invitation submission accepted for processing',
        });
    },
  );

  // GET /api/v1/invitations/bulk/:bulkId - Job progress and failures (requires invitations:bulk:read)
  app.get<{ Params: { bulkId: string } }>(
    '/:bulkId',
    { onRequest: app.requirePermission(Permission.BULK_INVITATIONS_READ) },
    async (request, reply) => {
      const job = await requireService().getJob(request.params.bulkId);
      return reply.status(200).send({ data: job });
    },
  );
};
