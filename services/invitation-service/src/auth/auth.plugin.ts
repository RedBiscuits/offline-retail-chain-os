import type {
  FastifyPluginAsync,
  FastifyRequest,
  onRequestAsyncHookHandler,
} from 'fastify';
import fp from 'fastify-plugin';
import {
  ForbiddenError,
  ServiceUnavailableError,
  UnauthorizedError,
} from '../utils/errors.js';
import { consoleLogger, type Logger } from '../utils/logger.js';
import {
  TokenVerificationError,
  type AuthenticatedUser,
  type TokenVerifier,
} from './jwt-verifier.js';
import type { Permission } from './permissions.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by `requirePermission` once the bearer token is verified. */
    user: AuthenticatedUser | null;
  }
  interface FastifyInstance {
    /**
     * `onRequest` hook that authenticates the bearer token and requires every
     * listed permission. Runs before body parsing, so unauthenticated callers
     * cannot make the server parse large payloads.
     */
    requirePermission(...permissions: Permission[]): onRequestAsyncHookHandler;
  }
}

export interface AuthPluginOptions {
  /** `null` when auth is not configured: protected routes respond 503. */
  readonly verifier: TokenVerifier | null;
  readonly logger?: Logger;
}

/**
 * Returns the authenticated user of a route protected by `requirePermission`.
 * Throws if called on an unprotected route, so audit fields are never blank.
 */
export function requireUser(request: FastifyRequest): AuthenticatedUser {
  if (!request.user) {
    throw new UnauthorizedError('Authentication required');
  }
  return request.user;
}

const BEARER_PATTERN = /^Bearer[ ]+([A-Za-z0-9\-_.~+/]+=*)[ ]*$/i;

function extractBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  return BEARER_PATTERN.exec(header)?.[1] ?? null;
}

function hasRequestBody(request: FastifyRequest): boolean {
  const length = request.headers['content-length'];
  return (
    request.headers['transfer-encoding'] !== undefined ||
    (length !== undefined && length !== '0')
  );
}

const authPluginImpl: FastifyPluginAsync<AuthPluginOptions> = async (
  app,
  opts,
) => {
  const logger = opts.logger ?? consoleLogger;

  app.decorateRequest('user', null);

  /** Authenticates the bearer token and checks permissions; throws on rejection. */
  const authorize = async (
    request: FastifyRequest,
    required: readonly Permission[],
  ): Promise<void> => {
    const verifier = opts.verifier;
    if (!verifier) {
      throw new ServiceUnavailableError(
        'Authentication is not configured for this service',
      );
    }

    if (!request.headers.authorization) {
      throw new UnauthorizedError('Authentication required');
    }
    const token = extractBearerToken(request);
    if (!token) {
      throw new UnauthorizedError(
        'Authorization header must use the Bearer scheme',
        'invalid_request',
      );
    }

    let user: AuthenticatedUser;
    try {
      user = await verifier.verify(token);
    } catch (err) {
      if (
        err instanceof TokenVerificationError &&
        err.kind === 'invalid_token'
      ) {
        logger.warn('Rejected bearer token', {
          method: request.method,
          url: request.url,
          code: err.code,
          reason: err.message,
        });
        throw new UnauthorizedError(
          'Invalid or expired token',
          'invalid_token',
        );
      }
      logger.error('Token verification unavailable', {
        error: err instanceof Error ? err.message : String(err),
      });
      throw new ServiceUnavailableError(
        'Unable to verify credentials, please retry',
      );
    }

    request.user = user;

    const missing = required.filter(
      (permission) => !user.permissions.has(permission),
    );
    if (missing.length > 0) {
      logger.warn('Denied request lacking permissions', {
        method: request.method,
        url: request.url,
        subject: user.subject,
        missing,
      });
      throw new ForbiddenError(
        'You do not have permission to perform this action',
        required,
      );
    }
  };

  app.decorate(
    'requirePermission',
    (...required: Permission[]): onRequestAsyncHookHandler =>
      async (request, reply) => {
        try {
          await authorize(request, required);
        } catch (err) {
          // The body is never parsed for rejected requests, but on a keep-alive
          // connection Node still receives and discards the whole upload.
          // Closing the connection stops a rejected client streaming it in.
          if (hasRequestBody(request)) {
            reply.header('connection', 'close');
          }
          throw err;
        }
      },
  );
};

export const authPlugin = fp(authPluginImpl, {
  name: 'invitation-service-auth',
  fastify: '5.x',
});
