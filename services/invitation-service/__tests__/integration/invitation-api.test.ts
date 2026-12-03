import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { silentLogger } from '../../src/utils/logger.js';
import { adminToken, authHeader, configWithAuth } from '../helpers/auth.js';

describe('Invitation API HTTP Integration Tests (Fastify Inject)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildApp({ config: configWithAuth(), logger: silentLogger });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health returns status 200 OK', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.service).toBe('invitation-service');
  });

  it('POST /api/v1/invitations creates an invitation and returns 201 Created', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: {
        recipient: {
          email: 'email@example.com',
          name: 'New User',
        },
        metadata: {
          inviterId: 'admin_1',
          inviterName: 'Chief Admin',
          organizationId: 'org_enterprise',
          role: 'Architect',
          customMessage: 'Welcome aboard!',
        },
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.data).toBeDefined();
    expect(body.data.id).toMatch(/^inv_/);
    expect(body.data.status).toBe('SENT');
    expect(body.data.token).toBeDefined();
  });

  it('GET /api/v1/invitations lists invitations with count', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/invitations',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.count).toBeGreaterThanOrEqual(1);
  });

  it('GET /api/v1/invitations/:id returns the created invitation', async () => {
    // Create first
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: {
        recipient: { email: 'email@example.com' },
        metadata: {
          inviterId: 'admin_2',
          inviterName: 'Admin Two',
          organizationId: 'org_enterprise',
          role: 'Member',
        },
      },
    });
    const createdId = createRes.json().data.id;

    // Fetch
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/invitations/${createdId}`,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.id).toBe(createdId);
  });

  it('GET /api/v1/invitations/:id returns 404 for unknown invitation', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/invitations/inv_does_not_exist',
    });

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NotFoundError');
  });

  it('POST /api/v1/invitations/:id/resend resends and increments resendCount', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: {
        recipient: { email: 'email@example.com' },
        metadata: {
          inviterId: 'admin_3',
          inviterName: 'Admin Three',
          organizationId: 'org_enterprise',
          role: 'Member',
        },
      },
    });
    const id = createRes.json().data.id;

    const resendRes = await app.inject({
      method: 'POST',
      url: `/api/v1/invitations/${id}/resend`,
    });

    expect(resendRes.statusCode).toBe(200);
    expect(resendRes.json().data.resendCount).toBe(1);
  });

  it('POST /api/v1/invitations/accept accepts invitation via token', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: {
        recipient: { email: 'email@example.com' },
        metadata: {
          inviterId: 'admin_4',
          inviterName: 'Admin Four',
          organizationId: 'org_enterprise',
          role: 'Senior Engineer',
        },
      },
    });
    const token = createRes.json().data.token;

    const acceptRes = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/accept',
      payload: { token },
    });

    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().data.status).toBe('ACCEPTED');
    expect(acceptRes.json().data.acceptedAt).toBeDefined();

    // Trying to accept again should return 409
    const secondAcceptRes = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/accept',
      payload: { token },
    });
    expect(secondAcceptRes.statusCode).toBe(409);
    expect(secondAcceptRes.json().error.code).toBe('ConflictError');
  });

  it('DELETE /api/v1/invitations/:id revokes the invitation', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: {
        recipient: { email: 'email@example.com' },
        metadata: {
          inviterId: 'admin_5',
          inviterName: 'Admin Five',
          organizationId: 'org_enterprise',
          role: 'Tester',
        },
      },
    });
    const id = createRes.json().data.id;

    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/invitations/${id}`,
      headers: authHeader(await adminToken('admin-revoker')),
    });

    expect(deleteRes.statusCode).toBe(200);
    expect(deleteRes.json().data.status).toBe('REVOKED');
    expect(deleteRes.json().data.revokedBy).toBe('admin-revoker');
    expect(deleteRes.json().data.revokedAt).toEqual(expect.any(Number));
  });

  it('GET /api/v1/invitations/:id/logs retrieves delivery audit records', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: {
        recipient: {
          email: 'email@example.com',
          phoneNumber: '+14155557788',
        },
        metadata: {
          inviterId: 'admin_6',
          inviterName: 'Admin Six',
          organizationId: 'org_enterprise',
          role: 'Lead',
        },
        channels: ['EMAIL', 'SMS'],
      },
    });
    const id = createRes.json().data.id;

    const logsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/invitations/${id}/logs`,
    });

    expect(logsRes.statusCode).toBe(200);
    const body = logsRes.json();
    expect(body.count).toBe(2);
    expect(body.data[0].invitationId).toBe(id);
  });

  it('POST /api/v1/invitations dispatches via WHATSAPP and records an audit log', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: {
        recipient: { phoneNumber: ['+1', '555', '010', '0199'].join(''), name: 'WhatsApp User' },
        metadata: {
          inviterId: 'admin_7',
          inviterName: 'Admin Seven',
          organizationId: 'org_enterprise',
          role: 'Analyst',
        },
        channels: ['WHATSAPP'],
      },
    });

    expect(createRes.statusCode).toBe(201);
    expect(createRes.json().data.status).toBe('SENT');
    expect(createRes.json().data.channels).toEqual(['WHATSAPP']);
    const id = createRes.json().data.id;

    const logsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/invitations/${id}/logs`,
    });

    const body = logsRes.json();
    expect(body.count).toBe(1);
    expect(body.data[0].channel).toBe('WHATSAPP');
    expect(body.data[0].provider).toBe('whatsapp-cloud');
    expect(body.data[0].status).toBe('SUCCESS');
    expect(body.data[0].providerMessageId).toMatch(/^wamid_/);
  });

  it('admin revoke and recipient accept at the same time: one 200, one 409, consistent state', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: {
        recipient: { email: 'email@example.com' },
        metadata: { inviterId: 'a', inviterName: 'A', organizationId: 'org_race', role: 'Dev' },
      },
    });
    const { id, token } = createRes.json().data;
    const adminHeaders = authHeader(await adminToken('racing-admin'));

    const [revokeRes, acceptRes] = await Promise.all([
      app.inject({ method: 'DELETE', url: `/api/v1/invitations/${id}`, headers: adminHeaders }),
      app.inject({ method: 'POST', url: '/api/v1/invitations/accept', payload: { token } }),
    ]);

    expect([revokeRes.statusCode, acceptRes.statusCode].sort()).toEqual([200, 409]);
    const final = (await app.inject({ method: 'GET', url: `/api/v1/invitations/${id}` })).json().data;
    expect(final.status).toBe(revokeRes.statusCode === 200 ? 'REVOKED' : 'ACCEPTED');
  });
});
