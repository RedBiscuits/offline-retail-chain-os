import {
  createRemoteJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
import type { AuthConfig } from '../config/index.js';
import { resolvePermissions, type Permission } from './permissions.js';

export interface AuthenticatedUser {
  /** The token's `sub` claim. */
  readonly subject: string;
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
  readonly permissions: ReadonlySet<Permission>;
}

export interface TokenVerifier {
  /** Resolves the authenticated user or rejects with {@link TokenVerificationError}. */
  verify(token: string): Promise<AuthenticatedUser>;
}

/**
 * `invalid_token`: the caller's token is unacceptable (401).
 * `unavailable`: verification could not be performed, e.g. JWKS endpoint down (503).
 */
export class TokenVerificationError extends Error {
  public readonly kind: 'invalid_token' | 'unavailable';
  public readonly code: string;

  constructor(
    kind: 'invalid_token' | 'unavailable',
    code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TokenVerificationError';
    this.kind = kind;
    this.code = code;
  }
}

export class AuthConfigError extends Error {
  constructor(message: string) {
    super(`Invalid auth configuration: ${message}`);
    this.name = 'AuthConfigError';
  }
}

const HMAC_ALGORITHMS = new Set(['HS256', 'HS384', 'HS512']);
const ASYMMETRIC_ALGORITHMS = new Set([
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
  'Ed25519',
]);
const MIN_SECRET_LENGTH = 32;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** jose error codes caused by the token itself (as opposed to our infrastructure). */
const INVALID_TOKEN_CODES = new Set([
  joseErrors.JWTExpired.code,
  joseErrors.JWTClaimValidationFailed.code,
  joseErrors.JWTInvalid.code,
  joseErrors.JWSInvalid.code,
  joseErrors.JWSSignatureVerificationFailed.code,
  joseErrors.JOSEAlgNotAllowed.code,
  joseErrors.JOSENotSupported.code,
  joseErrors.JWKSNoMatchingKey.code,
  joseErrors.JWKSMultipleMatchingKeys.code,
]);

/**
 * Builds a verifier from config. Returns `null` when auth is not configured
 * at all (protected routes then fail closed). Throws {@link AuthConfigError}
 * for partial or unsafe configuration so a bad deployment fails at startup.
 */
export function createJwtVerifier(config: AuthConfig): TokenVerifier | null {
  const { jwtSecret, jwksUrl, issuer, audience } = config;
  if (!jwtSecret && !jwksUrl) {
    return null;
  }
  if (jwtSecret && jwksUrl) {
    throw new AuthConfigError(
      'set either AUTH_JWT_SECRET or AUTH_JWKS_URL, not both',
    );
  }
  if (!issuer || !audience) {
    throw new AuthConfigError(
      'AUTH_JWT_ISSUER and AUTH_JWT_AUDIENCE are required',
    );
  }

  let key: Uint8Array | JWTVerifyGetKey;
  let algorithm: string;
  if (jwtSecret) {
    algorithm = config.algorithm ?? 'HS256';
    if (!HMAC_ALGORITHMS.has(algorithm)) {
      throw new AuthConfigError(
        `AUTH_JWT_SECRET requires an HMAC algorithm, got "${algorithm}"`,
      );
    }
    if (jwtSecret.length < MIN_SECRET_LENGTH) {
      throw new AuthConfigError(
        `AUTH_JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters`,
      );
    }
    key = new TextEncoder().encode(jwtSecret);
  } else {
    algorithm = config.algorithm ?? 'RS256';
    if (!ASYMMETRIC_ALGORITHMS.has(algorithm)) {
      throw new AuthConfigError(
        `AUTH_JWKS_URL requires an asymmetric algorithm, got "${algorithm}"`,
      );
    }
    key = createRemoteJWKSet(parseJwksUrl(jwksUrl ?? ''));
  }

  return {
    verify: async (token: string): Promise<AuthenticatedUser> => {
      const options = {
        algorithms: [algorithm],
        issuer,
        audience,
        clockTolerance: config.clockToleranceSeconds,
        requiredClaims: ['sub', 'exp'],
      };
      let payload: JWTPayload;
      try {
        ({ payload } =
          typeof key === 'function'
            ? await jwtVerify(token, key, options)
            : await jwtVerify(token, key, options));
      } catch (err) {
        throw classifyError(err);
      }
      return toUser(payload, config.rolesClaim);
    },
  };
}

function parseJwksUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AuthConfigError(`AUTH_JWKS_URL is not a valid URL: "${raw}"`);
  }
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))
  ) {
    throw new AuthConfigError(
      'AUTH_JWKS_URL must use https (http is allowed for localhost only)',
    );
  }
  return url;
}

function classifyError(err: unknown): TokenVerificationError {
  const code = err instanceof joseErrors.JOSEError ? err.code : 'ERR_UNKNOWN';
  const message = err instanceof Error ? err.message : String(err);
  return new TokenVerificationError(
    INVALID_TOKEN_CODES.has(code) ? 'invalid_token' : 'unavailable',
    code,
    message,
  );
}

function toUser(payload: JWTPayload, rolesClaim: string): AuthenticatedUser {
  const subject = payload.sub;
  if (typeof subject !== 'string' || subject === '') {
    throw new TokenVerificationError(
      'invalid_token',
      'ERR_INVALID_SUBJECT',
      '"sub" must be a non-empty string',
    );
  }
  const roles = toStringList(readClaim(payload, rolesClaim));
  // RFC 9068 `scope` (space-delimited) and the common `scp` (string or array).
  const scopes = [
    ...new Set([...splitScopes(payload.scope), ...splitScopes(payload.scp)]),
  ];
  return {
    subject,
    roles,
    scopes,
    permissions: resolvePermissions(roles, scopes),
  };
}

/** Exact claim name first (e.g. namespaced "https://x.com/roles"), then dotted path. */
function readClaim(payload: JWTPayload, claim: string): unknown {
  if (Object.hasOwn(payload, claim)) {
    return payload[claim];
  }
  let current: unknown = payload;
  for (const segment of claim.split('.')) {
    if (
      typeof current !== 'object' ||
      current === null ||
      !Object.hasOwn(current, segment)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function toStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : [];
}

function splitScopes(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.split(' ').filter(Boolean);
  }
  return toStringList(value);
}
