import { SignJWT, type JWTPayload } from 'jose';
import {
  loadConfig,
  type AppConfig,
  type AuthConfig,
} from '../../src/config/index.js';

export const TEST_JWT_SECRET = 'test-only-secret-at-least-32-characters-long!';
export const TEST_ISSUER = 'https://auth.test.example';
export const TEST_AUDIENCE = 'invitation-service';

export const TEST_AUTH_CONFIG: AuthConfig = {
  jwtSecret: TEST_JWT_SECRET,
  issuer: TEST_ISSUER,
  audience: TEST_AUDIENCE,
  rolesClaim: 'roles',
  clockToleranceSeconds: 0,
};

/** App config with HS256 auth enabled for tests. */
export function configWithAuth(overrides: Partial<AuthConfig> = {}): AppConfig {
  return { ...loadConfig(), auth: { ...TEST_AUTH_CONFIG, ...overrides } };
}

export interface SignOptions {
  readonly secret?: string;
  readonly algorithm?: string;
  readonly issuer?: string | null;
  readonly audience?: string | null;
  /** Seconds from now; negative for an already-expired token; null to omit `exp`. */
  readonly expiresInSeconds?: number | null;
  readonly notBeforeSeconds?: number;
}

/** Signs an HS* token; issuer/audience/exp default to values the test config accepts. */
export async function signToken(
  claims: JWTPayload = {},
  options: SignOptions = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({ sub: 'user-123', ...claims })
    .setProtectedHeader({ alg: options.algorithm ?? 'HS256' })
    .setIssuedAt(now);

  const issuer = options.issuer === undefined ? TEST_ISSUER : options.issuer;
  const audience =
    options.audience === undefined ? TEST_AUDIENCE : options.audience;
  const expiresIn =
    options.expiresInSeconds === undefined ? 300 : options.expiresInSeconds;
  if (issuer !== null) jwt.setIssuer(issuer);
  if (audience !== null) jwt.setAudience(audience);
  if (expiresIn !== null) jwt.setExpirationTime(now + expiresIn);
  if (options.notBeforeSeconds !== undefined)
    jwt.setNotBefore(now + options.notBeforeSeconds);

  return jwt.sign(new TextEncoder().encode(options.secret ?? TEST_JWT_SECRET));
}

export const adminToken = (sub = 'admin-user'): Promise<string> =>
  signToken({ sub, roles: ['admin'] });

export const authHeader = (token: string): { authorization: string } => ({
  authorization: `Bearer ${token}`,
});
