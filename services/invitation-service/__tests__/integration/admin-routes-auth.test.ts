import { connect, type AddressInfo, type Socket } from 'node:net';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { AuthConfigError } from '../../src/auth/jwt-verifier.js';
import { loadConfig } from '../../src/config/index.js';
import { AmqpMessageBroker } from '../../src/messaging/amqp-message-broker.js';
import { silentLogger } from '../../src/utils/logger.js';
import { authHeader, configWithAuth, signToken } from '../helpers/auth.js';
import {
  createFakeRabbitMq,
  type FakeRabbitMq,
} from '../helpers/fake-rabbitmq.js';

const QUEUE = 'bulk-invitations';

const newInvitation = {
  recipient: { email: 'email@example.com' },
  metadata: {
    inviterId: 'u1',
    inviterName: 'Lead',
    organizationId: 'org_auth',
    role: 'Member',
  },
};

interface ProtectedRoute {
  readonly name: string;
  readonly permission: string;
  readonly successStatus: number;
  /** Builds the request against fixtures created in beforeEach. */
  readonly request: (ctx: {
    invitationId: string;
    bulkId: string;
  }) => InjectOptions;
}

const PROTECTED_ROUTES: readonly ProtectedRoute[] = [
  {
    name: 'DELETE /api/v1/invitations/:id (revoke)',
    permission: 'invitations:revoke',
    successStatus: 200,
    request: ({ invitationId }) => ({
      method: 'DELETE',
      url: `/api/v1/invitations/${invitationId}`,
    }),
  },
  {
    name: 'POST /api/v1/invitations/bulk',
    permission: 'invitations:bulk:create',
    successStatus: 202,
    request: () => ({
      method: 'POST',
      url: '/api/v1/invitations/bulk',
      payload: { invitations: [newInvitation] },
    }),
  },
  {
    name: 'GET /api/v1/invitations/bulk/:bulkId',
    permission: 'invitations:bulk:read',
    successStatus: 200,
    request: ({ bulkId }) => ({
      method: 'GET',
      url: `/api/v1/invitations/bulk/${bulkId}`,
    }),
  },
];

describe('Admin route authorization (full app)', () => {
  let rabbit: FakeRabbitMq;
  let broker: AmqpMessageBroker;
  let app: FastifyInstance;
  let ctx: { invitationId: string; bulkId: string };

  beforeEach(async () => {
    rabbit = await createFakeRabbitMq();
    broker = await AmqpMessageBroker.connect({
      url: 'amqp://fake',
      queues: [QUEUE],
      logger: silentLogger,
      connectFn: rabbit.connectFn,
    });
    app = buildApp({
      config: configWithAuth(),
      messageBroker: broker,
      logger: silentLogger,
    });
    await app.ready();

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: newInvitation,
    });
    const bulk = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/bulk',
      headers: authHeader(await signToken({ roles: ['admin'] })),
      payload: { invitations: [newInvitation] },
    });
    ctx = { invitationId: created.json().data.id, bulkId: bulk.json().data.id };
  });

  afterEach(async () => {
    await app.close();
    await broker.close();
    await rabbit.dispose();
  });

  describe.each(PROTECTED_ROUTES)('$name', (route) => {
    const send = async (
      headers?: Record<string, string>,
    ): Promise<{ statusCode: number }> =>
      app.inject({ ...route.request(ctx), headers });

    it('401 without a token', async () => {
      expect((await send()).statusCode).toBe(401);
    });

    it('401 with an expired admin token', async () => {
      const token = await signToken(
        { roles: ['admin'] },
        { expiresInSeconds: -60 },
      );
      expect((await send(authHeader(token))).statusCode).toBe(401);
    });

    it('401 with an admin token from another issuer', async () => {
      const token = await signToken(
        { roles: ['admin'] },
        { issuer: 'https://evil.example' },
      );
      expect((await send(authHeader(token))).statusCode).toBe(401);
    });

    it('403 for an authenticated non-admin user', async () => {
      const token = await signToken({ roles: ['member'] });
      expect((await send(authHeader(token))).statusCode).toBe(403);
    });

    it('403 for a client holding only unrelated scopes', async () => {
      const others = PROTECTED_ROUTES.filter(
        (r) => r.permission !== route.permission,
      )
        .map((r) => r.permission)
        .join(' ');
      const token = await signToken({ scope: others });
      expect((await send(authHeader(token))).statusCode).toBe(403);
    });

    it('allowed for a client holding exactly the required scope', async () => {
      const token = await signToken({ scope: route.permission });
      expect((await send(authHeader(token))).statusCode).toBe(
        route.successStatus,
      );
    });

    it('allowed for the admin role', async () => {
      const token = await signToken({ roles: ['admin'] });
      expect((await send(authHeader(token))).statusCode).toBe(
        route.successStatus,
      );
    });
  });

  describe('rejected requests have no side effects', () => {
    it('a denied revoke leaves the invitation active', async () => {
      const member = authHeader(await signToken({ roles: ['member'] }));

      await app.inject({
        method: 'DELETE',
        url: `/api/v1/invitations/${ctx.invitationId}`,
        headers: member,
      });
      await app.inject({
        method: 'DELETE',
        url: `/api/v1/invitations/${ctx.invitationId}`,
      });

      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/invitations/${ctx.invitationId}`,
      });
      expect(res.json().data.status).toBe('SENT');
      expect(res.json().data.revokedBy).toBeUndefined();
    });

    it('a denied bulk submission publishes nothing to RabbitMQ', async () => {
      // Let the fixture job from beforeEach drain first.
      await vi.waitFor(async () =>
        expect((await rabbit.queueStats(QUEUE)).messageCount).toBe(0),
      );
      const before = await rabbit.queueStats(QUEUE);
      const member = authHeader(await signToken({ roles: ['member'] }));

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/invitations/bulk',
        headers: member,
        payload: { invitations: [newInvitation, newInvitation] },
      });

      expect(res.statusCode).toBe(403);
      expect(await rabbit.queueStats(QUEUE)).toEqual(before);
    });
  });

  it('rejects anonymous bulk uploads before reading the (up to 10 MB) body', async () => {
    // Larger than the route's body limit: 401 proves auth ran before parsing
    // (a 413 would mean the server buffered an anonymous caller's payload).
    const oversized = JSON.stringify({
      invitations: [],
      padding: 'x'.repeat(11 * 1024 * 1024),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/bulk',
      headers: { 'content-type': 'application/json' },
      payload: oversized,
    });

    expect(res.statusCode).toBe(401);
  });

  it('over a real socket, stops receiving an anonymous upload after rejecting it', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    let serverSocket: Socket | undefined;
    app.server.once('connection', (socket: Socket) => (serverSocket = socket));

    const size = 11 * 1024 * 1024;
    const started = Date.now();
    const statusLine = await new Promise<string>((resolve) => {
      const client = connect(port, '127.0.0.1');
      let response = '';
      let written = 0;
      const chunk = Buffer.alloc(64 * 1024, 'x');
      const pump = (): void => {
        while (written < size && !client.destroyed) {
          written += chunk.length;
          if (!client.write(chunk)) {
            client.once('drain', pump);
            return;
          }
        }
      };
      client.on('data', (data) => (response += data.toString()));
      client.on('error', () => {}); // EPIPE/ECONNRESET once the server hangs up
      client.on('close', () => resolve(response.split('\r\n')[0] ?? ''));
      client.write(
        `POST /api/v1/invitations/bulk HTTP/1.1\r\nHost: test\r\n` +
          `Content-Type: application/json\r\nContent-Length: ${size}\r\n\r\n`,
      );
      pump();
    });

    expect(statusLine).toBe('HTTP/1.1 401 Unauthorized');
    // The server hung up instead of draining the 11 MB payload.
    expect(serverSocket?.bytesRead ?? Infinity).toBeLessThan(4 * 1024 * 1024);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('records who revoked an invitation and who submitted a bulk job', async () => {
    const token = await signToken({ sub: 'ops-admin-7', roles: ['admin'] });

    const revoke = await app.inject({
      method: 'DELETE',
      url: `/api/v1/invitations/${ctx.invitationId}`,
      headers: authHeader(token),
    });
    const bulk = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/bulk',
      headers: authHeader(token),
      payload: { invitations: [newInvitation] },
    });

    expect(revoke.json().data).toMatchObject({
      status: 'REVOKED',
      revokedBy: 'ops-admin-7',
    });
    expect(bulk.json().data.submittedBy).toBe('ops-admin-7');
  });

  it('keeps the public invitation endpoints open', async () => {
    const requests: InjectOptions[] = [
      { method: 'GET', url: '/health' },
      { method: 'GET', url: '/api/v1/invitations' },
      { method: 'GET', url: `/api/v1/invitations/${ctx.invitationId}` },
      { method: 'GET', url: `/api/v1/invitations/${ctx.invitationId}/logs` },
      { method: 'POST', url: '/api/v1/invitations', payload: newInvitation },
    ];
    for (const request of requests) {
      const res = await app.inject(request);
      expect(res.statusCode, `${request.method} ${request.url}`).toBeLessThan(
        300,
      );
    }
  });
});

describe('Admin routes when auth is not configured', () => {
  it('fail closed with 503 while public routes keep working', async () => {
    const app = buildApp({ config: loadConfig(), logger: silentLogger });
    await app.ready();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: newInvitation,
    });
    const id = created.json().data.id;
    const token = await signToken({ roles: ['admin'] });

    const revoke = await app.inject({
      method: 'DELETE',
      url: `/api/v1/invitations/${id}`,
      headers: authHeader(token),
    });
    const bulk = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/bulk',
      headers: authHeader(token),
      payload: { invitations: [newInvitation] },
    });

    expect(created.statusCode).toBe(201);
    expect(revoke.statusCode).toBe(503);
    expect(revoke.json().error.message).toBe(
      'Authentication is not configured for this service',
    );
    expect(bulk.statusCode).toBe(503);
    const after = await app.inject({
      method: 'GET',
      url: `/api/v1/invitations/${id}`,
    });
    expect(after.json().data.status).toBe('SENT');
    await app.close();
  });

  it('refuses to build the app with partial auth configuration', () => {
    expect(() =>
      buildApp({
        config: configWithAuth({ audience: undefined }),
        logger: silentLogger,
      }),
    ).toThrow(AuthConfigError);
  });
});
