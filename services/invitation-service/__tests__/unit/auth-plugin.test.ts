import Fastify, { type FastifyInstance } from 'fastify';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { authPlugin, requireUser } from '../../src/auth/auth.plugin.js';
import {
  TokenVerificationError,
  createJwtVerifier,
  type TokenVerifier,
} from '../../src/auth/jwt-verifier.js';
import { Permission } from '../../src/auth/permissions.js';
import { registerErrorHandler } from '../../src/plugins/error-handler.js';
import type { Logger } from '../../src/utils/logger.js';
import { TEST_AUTH_CONFIG, authHeader, signToken } from '../helpers/auth.js';

describe('authPlugin', () => {
  let app: FastifyInstance;
  let logger: {
    info: Mock<Logger['info']>;
    warn: Mock<Logger['warn']>;
    error: Mock<Logger['error']>;
  };
  let handlerCalls: number;

  async function buildTestApp(
    verifier: TokenVerifier | null,
  ): Promise<FastifyInstance> {
    const instance = Fastify({ logger: false });
    registerErrorHandler(instance);
    await instance.register(authPlugin, { verifier, logger });

    instance.get(
      '/revoke',
      { onRequest: instance.requirePermission(Permission.INVITATIONS_REVOKE) },
      async (request) => {
        handlerCalls += 1;
        const user = requireUser(request);
        return { subject: user.subject, permissions: [...user.permissions] };
      },
    );
    instance.get(
      '/bulk-admin',
      {
        onRequest: instance.requirePermission(
          Permission.BULK_INVITATIONS_CREATE,
          Permission.BULK_INVITATIONS_READ,
        ),
      },
      async () => ({ ok: true }),
    );
    instance.post(
      '/upload',
      {
        onRequest: instance.requirePermission(
          Permission.BULK_INVITATIONS_CREATE,
        ),
        bodyLimit: 1024,
      },
      async () => {
        handlerCalls += 1;
        return { ok: true };
      },
    );
    instance.get('/public', async (request) => ({ user: request.user }));
    instance.get('/misused', async (request) => requireUser(request));
    await instance.ready();
    return instance;
  }

  beforeEach(async () => {
    handlerCalls = 0;
    logger = {
      info: vi.fn<Logger['info']>(),
      warn: vi.fn<Logger['warn']>(),
      error: vi.fn<Logger['error']>(),
    };
    app = await buildTestApp(createJwtVerifier(TEST_AUTH_CONFIG));
  });

  afterEach(async () => {
    await app.close();
  });

  describe('401 Unauthorized', () => {
    it('rejects requests without an Authorization header', async () => {
      const res = await app.inject({ method: 'GET', url: '/revoke' });

      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toBe(
        'Bearer realm="invitation-service"',
      );
      expect(res.json().error).toMatchObject({
        code: 'UnauthorizedError',
        message: 'Authentication required',
      });
      expect(handlerCalls).toBe(0);
    });

    it.each([
      ['Basic scheme', 'Basic dXNlcjpwYXNz'],
      ['Bearer without token', 'Bearer '],
      ['token without scheme', 'eyJhbGciOiJIUzI1NiJ9.e30.sig'],
      ['token containing spaces', 'Bearer abc def'],
    ])(
      'rejects a malformed header (%s) as invalid_request',
      async (_label, authorization) => {
        const res = await app.inject({
          method: 'GET',
          url: '/revoke',
          headers: { authorization },
        });

        expect(res.statusCode).toBe(401);
        expect(res.headers['www-authenticate']).toBe(
          'Bearer realm="invitation-service", error="invalid_request"',
        );
      },
    );

    it('rejects an invalid token without leaking verification details', async () => {
      const token = await signToken(
        { roles: ['admin'] },
        { expiresInSeconds: -60 },
      );

      const res = await app.inject({
        method: 'GET',
        url: '/revoke',
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toBe(
        'Bearer realm="invitation-service", error="invalid_token"',
      );
      expect(res.json().error.message).toBe('Invalid or expired token');
      // jose's internal reason/code must not reach the client.
      expect(res.body).not.toContain('claim');
      expect(res.body).not.toContain('ERR_JWT');
      // The reason is logged server-side for monitoring; the token never is.
      expect(logger.warn).toHaveBeenCalledWith(
        'Rejected bearer token',
        expect.objectContaining({ code: 'ERR_JWT_EXPIRED', url: '/revoke' }),
      );
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(token);
      expect(handlerCalls).toBe(0);
    });

    it('authenticates before the body is parsed (no 413 for anonymous callers)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/upload',
        payload: { data: 'x'.repeat(5000) },
      });

      expect(res.statusCode).toBe(401);
      expect(handlerCalls).toBe(0);
    });

    it('applies the body limit only after successful authentication', async () => {
      const token = await signToken({ roles: ['admin'] });
      const res = await app.inject({
        method: 'POST',
        url: '/upload',
        headers: authHeader(token),
        payload: { data: 'x'.repeat(5000) },
      });

      expect(res.statusCode).toBe(413);
    });
  });

  describe('connection handling for rejected uploads', () => {
    it('closes the connection when rejecting a request that carries a body', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/upload',
        payload: { data: 'x'.repeat(500) },
      });

      expect(res.statusCode).toBe(401);
      expect(res.headers.connection).toBe('close');
    });

    it('closes the connection for chunked bodies too', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/upload',
        headers: {
          'transfer-encoding': 'chunked',
          'content-type': 'application/json',
        },
        payload: '{"data":"x"}',
      });

      expect(res.statusCode).toBe(401);
      expect(res.headers.connection).toBe('close');
    });

    it('closes the connection on 403 with a body as well', async () => {
      const token = await signToken({ roles: ['member'] });
      const res = await app.inject({
        method: 'POST',
        url: '/upload',
        headers: authHeader(token),
        payload: { data: 'x' },
      });

      expect(res.statusCode).toBe(403);
      expect(res.headers.connection).toBe('close');
    });

    it('keeps the connection alive for body-less rejections', async () => {
      const res = await app.inject({ method: 'GET', url: '/revoke' });

      expect(res.statusCode).toBe(401);
      expect(res.headers.connection).not.toBe('close');
    });

    it('keeps the connection alive for authorized uploads', async () => {
      const token = await signToken({ roles: ['admin'] });
      const res = await app.inject({
        method: 'POST',
        url: '/upload',
        headers: authHeader(token),
        payload: { data: 'x' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers.connection).not.toBe('close');
    });
  });

  describe('403 Forbidden', () => {
    it('rejects an authenticated user lacking the permission', async () => {
      const token = await signToken({ sub: 'bob', roles: ['member'] });

      const res = await app.inject({
        method: 'GET',
        url: '/revoke',
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(403);
      expect(res.headers['www-authenticate']).toBe(
        'Bearer realm="invitation-service", error="insufficient_scope", scope="invitations:revoke"',
      );
      expect(res.json().error).toMatchObject({
        code: 'ForbiddenError',
        message: 'You do not have permission to perform this action',
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Denied request lacking permissions',
        expect.objectContaining({
          subject: 'bob',
          missing: ['invitations:revoke'],
        }),
      );
      expect(handlerCalls).toBe(0);
    });

    it('requires every listed permission, not just one', async () => {
      const token = await signToken({ scope: 'invitations:bulk:create' });

      const res = await app.inject({
        method: 'GET',
        url: '/bulk-admin',
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(403);
      expect(res.headers['www-authenticate']).toContain(
        'scope="invitations:bulk:create invitations:bulk:read"',
      );
    });
  });

  describe('authorized access', () => {
    it('allows the admin role and exposes the user to the handler', async () => {
      const token = await signToken({ sub: 'alice', roles: ['admin'] });

      const res = await app.inject({
        method: 'GET',
        url: '/revoke',
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().subject).toBe('alice');
      expect(handlerCalls).toBe(1);
    });

    it('allows a client holding the exact permission as an OAuth scope', async () => {
      const token = await signToken({
        sub: 'backoffice-svc',
        scope: 'invitations:revoke',
      });

      const res = await app.inject({
        method: 'GET',
        url: '/revoke',
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().permissions).toEqual(['invitations:revoke']);
    });

    it('accepts a case-insensitive Bearer scheme', async () => {
      const token = await signToken({ roles: ['admin'] });

      const res = await app.inject({
        method: 'GET',
        url: '/revoke',
        headers: { authorization: `bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
    });

    it('leaves unprotected routes untouched (user stays null)', async () => {
      const res = await app.inject({ method: 'GET', url: '/public' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ user: null });
    });

    it('requireUser() refuses to run on a route without requirePermission', async () => {
      const res = await app.inject({ method: 'GET', url: '/misused' });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('fail-closed behaviour (503)', () => {
    it('rejects protected routes when auth is not configured', async () => {
      await app.close();
      app = await buildTestApp(null);
      const token = await signToken({ roles: ['admin'] });

      const res = await app.inject({
        method: 'GET',
        url: '/revoke',
        headers: authHeader(token),
      });
      const publicRes = await app.inject({ method: 'GET', url: '/public' });

      expect(res.statusCode).toBe(503);
      expect(res.json().error.message).toBe(
        'Authentication is not configured for this service',
      );
      expect(publicRes.statusCode).toBe(200);
      expect(handlerCalls).toBe(0);
    });

    it.each([
      [
        'verification unavailable',
        new TokenVerificationError(
          'unavailable',
          'ERR_JWKS_TIMEOUT',
          'timeout',
        ),
      ],
      ['unexpected verifier error', new Error('boom')],
    ])('responds 503 and logs when %s', async (_label, failure) => {
      await app.close();
      app = await buildTestApp({
        verify: vi.fn<TokenVerifier['verify']>().mockRejectedValue(failure),
      });

      const res = await app.inject({
        method: 'GET',
        url: '/revoke',
        headers: authHeader('any.token.value'),
      });

      expect(res.statusCode).toBe(503);
      expect(res.json().error.message).toBe(
        'Unable to verify credentials, please retry',
      );
      expect(logger.error).toHaveBeenCalledWith(
        'Token verification unavailable',
        expect.objectContaining({ error: failure.message }),
      );
      expect(handlerCalls).toBe(0);
    });
  });
});
