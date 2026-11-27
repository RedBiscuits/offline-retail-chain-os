import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  SignJWT,
  exportJWK,
  exportSPKI,
  generateKeyPair,
  type CryptoKey,
  type JWK,
} from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuthConfigError,
  TokenVerificationError,
  createJwtVerifier,
  type TokenVerifier,
} from '../../src/auth/jwt-verifier.js';
import { Permission } from '../../src/auth/permissions.js';
import type { AuthConfig } from '../../src/config/index.js';
import {
  TEST_AUDIENCE,
  TEST_AUTH_CONFIG,
  TEST_ISSUER,
  signToken,
} from '../helpers/auth.js';

async function verifyError(
  verifier: TokenVerifier,
  token: string,
): Promise<TokenVerificationError> {
  const error = await verifier.verify(token).then(
    () => {
      throw new Error('expected token to be rejected');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(TokenVerificationError);
  return error as TokenVerificationError;
}

function hsVerifier(overrides: Partial<AuthConfig> = {}): TokenVerifier {
  const verifier = createJwtVerifier({ ...TEST_AUTH_CONFIG, ...overrides });
  if (!verifier) throw new Error('verifier should be configured');
  return verifier;
}

describe('createJwtVerifier configuration', () => {
  const base: AuthConfig = { rolesClaim: 'roles', clockToleranceSeconds: 0 };

  it('returns null when no key source is configured (auth disabled)', () => {
    expect(createJwtVerifier(base)).toBeNull();
  });

  it.each<[string, Partial<AuthConfig>, string]>([
    [
      'both secret and JWKS',
      {
        jwtSecret: 'x'.repeat(32),
        jwksUrl: 'https://idp.example/jwks',
        issuer: 'i',
        audience: 'a',
      },
      'not both',
    ],
    [
      'missing issuer',
      { jwtSecret: 'x'.repeat(32), audience: 'a' },
      'AUTH_JWT_ISSUER and AUTH_JWT_AUDIENCE are required',
    ],
    [
      'missing audience',
      { jwtSecret: 'x'.repeat(32), issuer: 'i' },
      'AUTH_JWT_ISSUER and AUTH_JWT_AUDIENCE are required',
    ],
    [
      'short secret',
      { jwtSecret: 'too-short', issuer: 'i', audience: 'a' },
      'at least 32 characters',
    ],
    [
      'secret with RS256',
      {
        jwtSecret: 'x'.repeat(32),
        issuer: 'i',
        audience: 'a',
        algorithm: 'RS256',
      },
      'requires an HMAC algorithm',
    ],
    [
      'secret with "none"',
      {
        jwtSecret: 'x'.repeat(32),
        issuer: 'i',
        audience: 'a',
        algorithm: 'none',
      },
      'requires an HMAC algorithm',
    ],
    [
      'JWKS with HS256',
      {
        jwksUrl: 'https://idp.example/jwks',
        issuer: 'i',
        audience: 'a',
        algorithm: 'HS256',
      },
      'requires an asymmetric algorithm',
    ],
    [
      'JWKS over plain http',
      { jwksUrl: 'http://idp.example/jwks', issuer: 'i', audience: 'a' },
      'must use https',
    ],
    [
      'invalid JWKS URL',
      { jwksUrl: 'not a url', issuer: 'i', audience: 'a' },
      'not a valid URL',
    ],
  ])('rejects %s', (_label, overrides, message) => {
    expect(() => createJwtVerifier({ ...base, ...overrides })).toThrow(
      AuthConfigError,
    );
    expect(() => createJwtVerifier({ ...base, ...overrides })).toThrow(message);
  });

  it('allows http JWKS URLs for localhost only', () => {
    expect(
      createJwtVerifier({
        ...base,
        jwksUrl: 'http://localhost:8080/jwks',
        issuer: 'i',
        audience: 'a',
      }),
    ).not.toBeNull();
  });
});

describe('HS256 token verification', () => {
  const verifier = hsVerifier();

  it('accepts a valid token and maps roles, scopes and permissions', async () => {
    const user = await verifier.verify(
      await signToken({
        sub: 'alice',
        roles: ['admin', 'member'],
        scope: 'openid profile',
      }),
    );

    expect(user.subject).toBe('alice');
    expect(user.roles).toEqual(['admin', 'member']);
    expect(user.scopes).toEqual(['openid', 'profile']);
    expect(user.permissions.has(Permission.INVITATIONS_REVOKE)).toBe(true);
  });

  it('grants no permissions to a valid token without admin role or scopes', async () => {
    const user = await verifier.verify(await signToken({ roles: ['member'] }));
    expect(user.permissions.size).toBe(0);
  });

  it.each<[string, () => Promise<string>, string]>([
    [
      'expired',
      (): Promise<string> => signToken({}, { expiresInSeconds: -60 }),
      'ERR_JWT_EXPIRED',
    ],
    [
      'not yet valid (nbf)',
      (): Promise<string> => signToken({}, { notBeforeSeconds: 120 }),
      'ERR_JWT_CLAIM_VALIDATION_FAILED',
    ],
    [
      'signed with another secret',
      (): Promise<string> =>
        signToken({}, { secret: 'another-secret-that-is-32-chars-long!!' }),
      'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
    ],
    [
      'wrong issuer',
      (): Promise<string> => signToken({}, { issuer: 'https://evil.example' }),
      'ERR_JWT_CLAIM_VALIDATION_FAILED',
    ],
    [
      'wrong audience',
      (): Promise<string> => signToken({}, { audience: 'other-service' }),
      'ERR_JWT_CLAIM_VALIDATION_FAILED',
    ],
    [
      'missing issuer',
      (): Promise<string> => signToken({}, { issuer: null }),
      'ERR_JWT_CLAIM_VALIDATION_FAILED',
    ],
    [
      'missing audience',
      (): Promise<string> => signToken({}, { audience: null }),
      'ERR_JWT_CLAIM_VALIDATION_FAILED',
    ],
    [
      'missing exp (never expires)',
      (): Promise<string> => signToken({}, { expiresInSeconds: null }),
      'ERR_JWT_CLAIM_VALIDATION_FAILED',
    ],
    [
      'missing sub',
      (): Promise<string> => signToken({ sub: undefined }),
      'ERR_JWT_CLAIM_VALIDATION_FAILED',
    ],
    [
      'empty sub',
      (): Promise<string> => signToken({ sub: '' }),
      'ERR_INVALID_SUBJECT',
    ],
    [
      'HS512 when HS256 is pinned',
      (): Promise<string> => signToken({}, { algorithm: 'HS512' }),
      'ERR_JOSE_ALG_NOT_ALLOWED',
    ],
  ])('rejects a token that is %s', async (_label, makeToken, code) => {
    const error = await verifyError(verifier, await makeToken());
    expect(error.kind).toBe('invalid_token');
    expect(error.code).toBe(code);
  });

  it('rejects unsigned "alg: none" tokens', async () => {
    const b64 = (o: object): string =>
      Buffer.from(JSON.stringify(o)).toString('base64url');
    const token = `${b64({ alg: 'none' })}.${b64({ sub: 'x', iss: TEST_ISSUER, aud: TEST_AUDIENCE, exp: 9999999999 })}.`;

    const error = await verifyError(verifier, token);
    expect(error).toMatchObject({
      kind: 'invalid_token',
      code: 'ERR_JOSE_ALG_NOT_ALLOWED',
    });
  });

  it('rejects an RS256 token (algorithm confusion)', async () => {
    const { privateKey } = await generateKeyPair('RS256');
    const token = await new SignJWT({ sub: 'x' })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(TEST_ISSUER)
      .setAudience(TEST_AUDIENCE)
      .setExpirationTime('5m')
      .sign(privateKey);

    const error = await verifyError(verifier, token);
    expect(error).toMatchObject({
      kind: 'invalid_token',
      code: 'ERR_JOSE_ALG_NOT_ALLOWED',
    });
  });

  it.each(['garbage', 'a.b', 'a.b.c', ''])(
    'rejects malformed token %j',
    async (token) => {
      const error = await verifyError(verifier, token);
      expect(error.kind).toBe('invalid_token');
    },
  );

  it('honours the configured clock tolerance', async () => {
    const recentlyExpired = await signToken({}, { expiresInSeconds: -10 });

    await expect(
      hsVerifier({ clockToleranceSeconds: 30 }).verify(recentlyExpired),
    ).resolves.toMatchObject({
      subject: 'user-123',
    });
    await expect(
      hsVerifier({ clockToleranceSeconds: 0 }).verify(recentlyExpired),
    ).rejects.toThrow('"exp" claim timestamp check failed');
  });

  describe('claim mapping', () => {
    it('reads roles from a nested path (e.g. Keycloak realm_access.roles)', async () => {
      const user = await hsVerifier({
        rolesClaim: 'realm_access.roles',
      }).verify(await signToken({ realm_access: { roles: ['admin'] } }));
      expect(user.roles).toEqual(['admin']);
      expect(user.permissions.size).toBe(3);
    });

    it('reads roles from a namespaced claim containing dots (e.g. Auth0)', async () => {
      const user = await hsVerifier({
        rolesClaim: 'https://acme.example/roles',
      }).verify(await signToken({ 'https://acme.example/roles': ['admin'] }));
      expect(user.roles).toEqual(['admin']);
    });

    it('ignores malformed roles claims and non-string entries', async () => {
      const stringRole = await verifier.verify(
        await signToken({ roles: 'admin' }),
      );
      const mixed = await verifier.verify(
        await signToken({ roles: ['admin', 42, null] }),
      );

      expect(stringRole.roles).toEqual([]);
      expect(stringRole.permissions.size).toBe(0);
      expect(mixed.roles).toEqual(['admin']);
    });

    it('returns no roles when a nested path is missing', async () => {
      const user = await hsVerifier({
        rolesClaim: 'realm_access.roles',
      }).verify(await signToken({ realm_access: 'nope' }));
      expect(user.roles).toEqual([]);
    });

    it('merges `scope` (string) and `scp` (string or array) without duplicates', async () => {
      const user = await verifier.verify(
        await signToken({
          scope: 'invitations:revoke openid',
          scp: ['openid', 'invitations:bulk:read'],
        }),
      );
      expect(user.scopes).toEqual([
        'invitations:revoke',
        'openid',
        'invitations:bulk:read',
      ]);
      expect([...user.permissions].sort()).toEqual([
        Permission.BULK_INVITATIONS_READ,
        Permission.INVITATIONS_REVOKE,
      ]);
    });
  });
});

describe('JWKS (asymmetric) token verification', () => {
  let server: Server;
  let jwksUrl: string;
  let signingKey: CryptoKey;
  let publicJwk: JWK;
  let publicPem: string;
  let respond: (res: import('node:http').ServerResponse) => void;

  beforeAll(async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    signingKey = privateKey;
    publicJwk = {
      ...(await exportJWK(publicKey)),
      kid: 'key-1',
      alg: 'RS256',
      use: 'sig',
    };
    publicPem = await exportSPKI(publicKey);

    server = createServer((_req, res) => respond(res));
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    jwksUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/.well-known/jwks.json`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const serveJwks = (): void => {
    respond = (res): void => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [publicJwk] }));
    };
  };

  const rsToken = (
    kid = 'key-1',
    key: CryptoKey = signingKey,
  ): Promise<string> =>
    new SignJWT({ sub: 'idp-user', roles: ['admin'] })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(TEST_ISSUER)
      .setAudience(TEST_AUDIENCE)
      .setExpirationTime('5m')
      .sign(key);

  const jwksVerifier = (url = jwksUrl): TokenVerifier => {
    const verifier = createJwtVerifier({
      jwksUrl: url,
      issuer: TEST_ISSUER,
      audience: TEST_AUDIENCE,
      rolesClaim: 'roles',
      clockToleranceSeconds: 0,
    });
    if (!verifier) throw new Error('verifier should be configured');
    return verifier;
  };

  it('verifies RS256 tokens against the identity provider key set', async () => {
    serveJwks();
    const user = await jwksVerifier().verify(await rsToken());
    expect(user.subject).toBe('idp-user');
    expect(user.permissions.size).toBe(3);
  });

  it('rejects tokens signed by a key not in the key set', async () => {
    serveJwks();
    const { privateKey: rogueKey } = await generateKeyPair('RS256');

    const error = await verifyError(
      jwksVerifier(),
      await rsToken('key-1', rogueKey),
    );
    expect(error.kind).toBe('invalid_token');
  });

  it('rejects HS256 tokens forged with the public key as HMAC secret', async () => {
    serveJwks();
    const forged = await new SignJWT({ sub: 'attacker', roles: ['admin'] })
      .setProtectedHeader({ alg: 'HS256', kid: 'key-1' })
      .setIssuer(TEST_ISSUER)
      .setAudience(TEST_AUDIENCE)
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(publicPem));

    const error = await verifyError(jwksVerifier(), forged);
    expect(error).toMatchObject({
      kind: 'invalid_token',
      code: 'ERR_JOSE_ALG_NOT_ALLOWED',
    });
  });

  it('reports "unavailable" (not invalid_token) when the JWKS endpoint errors', async () => {
    respond = (res): void => {
      res.writeHead(500);
      res.end('upstream failure');
    };

    const error = await verifyError(jwksVerifier(), await rsToken());
    expect(error.kind).toBe('unavailable');
  });

  it('reports "unavailable" when the JWKS endpoint is unreachable', async () => {
    const unreachable = 'http://127.0.0.1:1/.well-known/jwks.json';

    const error = await verifyError(jwksVerifier(unreachable), await rsToken());
    expect(error.kind).toBe('unavailable');
  });
});
