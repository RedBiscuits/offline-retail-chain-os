export class AppError extends Error {
  public readonly statusCode: number;
  public readonly isOperational: boolean;
  public readonly details?: unknown;
  /** Extra response headers, e.g. `WWW-Authenticate` for 401/403. */
  public readonly headers?: Readonly<Record<string, string>>;

  constructor(
    message: string,
    statusCode = 500,
    details?: unknown,
    headers?: Readonly<Record<string, string>>,
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.isOperational = true;
    this.details = details;
    this.headers = headers;
    Error.captureStackTrace(this, this.constructor);
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 400, details);
  }
}

export class NotFoundError extends AppError {
  constructor(resource = 'Resource') {
    super(`${resource} was not found`, 404);
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(message, 409);
  }
}

export class NotificationDeliveryError extends AppError {
  constructor(channel: string, provider: string, reason: string) {
    super(`Failed to dispatch notification via ${channel} (${provider}): ${reason}`, 502);
  }
}

/** RFC 6750 bearer token challenge. */
function bearerChallenge(params: Readonly<Record<string, string>>): string {
  const attributes = Object.entries({ realm: 'invitation-service', ...params })
    .map(([key, value]) => `${key}="${value}"`)
    .join(', ');
  return `Bearer ${attributes}`;
}

export class UnauthorizedError extends AppError {
  constructor(message: string, bearerError?: 'invalid_request' | 'invalid_token') {
    super(message, 401, undefined, {
      'www-authenticate': bearerChallenge(bearerError ? { error: bearerError } : {}),
    });
  }
}

export class ForbiddenError extends AppError {
  constructor(message: string, requiredScopes: readonly string[]) {
    super(message, 403, undefined, {
      'www-authenticate': bearerChallenge({
        error: 'insufficient_scope',
        scope: requiredScopes.join(' '),
      }),
    });
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message: string) {
    super(message, 503);
  }
}
