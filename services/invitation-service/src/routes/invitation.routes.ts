import type { FastifyPluginAsync } from 'fastify';
import type { InvitationService } from '../services/InvitationService.js';
import type { AuditService } from '../services/AuditService.js';
import type { CreateInvitationInput, InvitationStatus } from '../types/invitation.types.js';
import { requireUser } from '../auth/auth.plugin.js';
import { Permission } from '../auth/permissions.js';

export interface InvitationRoutesOptions {
  readonly invitationService: InvitationService;
  readonly auditService: AuditService;
}

export const invitationRoutes: FastifyPluginAsync<InvitationRoutesOptions> = async (app, opts) => {
  const { invitationService, auditService } = opts;

  // POST /api/v1/invitations - Create and send invitation
  app.post<{ Body: CreateInvitationInput }>('/', async (request, reply) => {
    const invitation = await invitationService.createAndSend(request.body);
    return reply.status(201).send({
      data: invitation,
    });
  });

  // GET /api/v1/invitations - List invitations with filters
  app.get<{
    Querystring: { organizationId?: string; status?: InvitationStatus };
  }>('/', async (request, reply) => {
    const items = await invitationService.list(request.query);
    return reply.status(200).send({
      data: items,
      count: items.length,
    });
  });

  // POST /api/v1/invitations/accept - Accept invitation token
  app.post<{ Body: { token: string } }>('/accept', async (request, reply) => {
    if (!request.body?.token) {
      return reply.status(400).send({
        error: {
          code: 'ValidationError',
          message: 'Missing "token" in request body',
          statusCode: 400,
        },
      });
    }
    const invitation = await invitationService.accept(request.body.token);
    return reply.status(200).send({
      data: invitation,
      message: 'Invitation accepted successfully',
    });
  });

  // GET /api/v1/invitations/:id - Get invitation by ID
  app.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
    const invitation = await invitationService.getById(request.params.id);
    return reply.status(200).send({
      data: invitation,
    });
  });

  // POST /api/v1/invitations/:id/resend - Resend invitation
  app.post<{ Params: { id: string } }>('/:id/resend', async (request, reply) => {
    const invitation = await invitationService.resend(request.params.id);
    return reply.status(200).send({
      data: invitation,
      message: 'Invitation resent successfully',
    });
  });

  // DELETE /api/v1/invitations/:id - Revoke invitation (requires invitations:revoke)
  app.delete<{ Params: { id: string } }>(
    '/:id',
    { onRequest: app.requirePermission(Permission.INVITATIONS_REVOKE) },
    async (request, reply) => {
      const invitation = await invitationService.revoke(
        request.params.id,
        requireUser(request).subject,
      );
      return reply.status(200).send({
        data: invitation,
        message: 'Invitation revoked successfully',
      });
    },
  );

  // GET /api/v1/invitations/:id/logs - Get delivery audit logs
  app.get<{ Params: { id: string } }>('/:id/logs', async (request, reply) => {
    const logs = await auditService.getDeliveryHistory(request.params.id);
    return reply.status(200).send({
      data: logs,
      count: logs.length,
    });
  });
};
