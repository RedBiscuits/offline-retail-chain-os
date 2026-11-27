export interface ServerConfig {
  readonly port: number;
  readonly host: string;
}

export interface TwilioConfig {
  readonly accountSid: string;
  readonly authToken: string;
  readonly fromPhoneNumber: string;
  readonly mockMode: boolean;
}

export interface WhatsAppConfig {
  /** WhatsApp Business phone number ID used as the sender (Cloud API path param). */
  readonly phoneNumberId: string;
  /** Name of the pre-approved invitation template registered with Meta. */
  readonly templateName: string;
  /** Template language/locale code, e.g. "en_US". */
  readonly templateLanguage: string;
}

export interface EmailConfig {
  readonly defaultProvider: 'sendgrid' | 'smtp';
  readonly fromEmail: string;
  readonly fromName: string;
  readonly sendgridApiKey?: string;
  readonly smtpHost?: string;
  readonly smtpPort?: number;
}

export interface InvitationPolicyConfig {
  readonly defaultExpiryHours: number;
  readonly maxResendAttempts: number;
  readonly appBaseUrl: string;
}

export interface RabbitMqConfig {
  /** AMQP connection URL. When unset, bulk invitations are disabled. */
  readonly url?: string;
  readonly bulkInvitationsQueue: string;
  /** Max unacknowledged batch messages in flight per consumer. */
  readonly prefetch: number;
  /** Connection retries at startup before failing fast. */
  readonly initialConnectRetries: number;
}

export interface BulkInvitationConfig {
  /** Maximum invitations accepted in a single bulk submission. */
  readonly maxInvitations: number;
  /** Invitations per queue message, processed concurrently by the consumer. */
  readonly batchSize: number;
}

export interface AuthConfig {
  /** HMAC secret (>= 32 chars) for HS256/384/512 tokens. Mutually exclusive with `jwksUrl`. */
  readonly jwtSecret?: string;
  /** JWKS endpoint of the identity provider for asymmetric (RS/PS/ES/EdDSA) tokens. */
  readonly jwksUrl?: string;
  /** Required `iss` claim. Mandatory when auth is configured. */
  readonly issuer?: string;
  /** Required `aud` claim. Mandatory when auth is configured. */
  readonly audience?: string;
  /** The single accepted signing algorithm. Default: HS256 (secret) / RS256 (JWKS). */
  readonly algorithm?: string;
  /** Claim holding the user's roles; dotted paths (e.g. `realm_access.roles`) are supported. */
  readonly rolesClaim: string;
  readonly clockToleranceSeconds: number;
}

export interface FcmConfig {
  /** Firebase project ID (path parameter of the FCM HTTP v1 API). */
  readonly projectId: string;
}

export interface ReminderConfig {
  /** Delay after creation before an unaccepted invitation gets a push reminder. */
  readonly delayHours: number;
  /** How often the scheduler looks for due jobs. */
  readonly pollIntervalMs: number;
  /** Due jobs executed concurrently. */
  readonly concurrency: number;
  /** Total attempts for a job whose failures are retryable. */
  readonly maxAttempts: number;
  /** First retry delay; doubles with each attempt. */
  readonly retryBaseDelayMs: number;
}

export interface ShutdownConfig {
  /** Upper bound for each graceful-shutdown step (HTTP close, queue drain, ...). */
  readonly timeoutMs: number;
}

export interface AppConfig {
  readonly env: string;
  readonly server: ServerConfig;
  readonly twilio: TwilioConfig;
  readonly whatsapp: WhatsAppConfig;
  readonly email: EmailConfig;
  readonly policy: InvitationPolicyConfig;
  readonly rabbitmq: RabbitMqConfig;
  readonly bulk: BulkInvitationConfig;
  readonly auth: AuthConfig;
  readonly fcm: FcmConfig;
  readonly reminders: ReminderConfig;
  readonly shutdown: ShutdownConfig;
}

export function loadConfig(): AppConfig {
  const env = process.env;

  return {
    env: env.NODE_ENV ?? 'development',
    server: {
      port: parseInt(env.PORT ?? '3000', 10),
      host: env.HOST ?? '0.0.0.0',
    },
    twilio: {
      accountSid: env.TWILIO_ACCOUNT_SID ?? 'AC_mock_twilio_account_sid_12345',
      authToken: env.TWILIO_AUTH_TOKEN ?? 'PASSWORD_OF_AKAKAKA',
      fromPhoneNumber: env.TWILIO_FROM_NUMBER ?? '+15550199000',
      mockMode: env.TWILIO_MOCK_MODE !== 'false',
    },
    whatsapp: {
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID ?? 'mock_whatsapp_phone_number_id',
      templateName: env.WHATSAPP_TEMPLATE_NAME ?? 'invitation_v1',
      templateLanguage: env.WHATSAPP_TEMPLATE_LANGUAGE ?? 'en_US',
    },
    email: {
      defaultProvider: (env.EMAIL_PROVIDER as 'sendgrid' | 'smtp') ?? 'sendgrid',
      fromEmail: env.EMAIL_FROM ?? 'email@example.com',
      fromName: env.EMAIL_FROM_NAME ?? 'Acme Platform',
      sendgridApiKey: env.SENDGRID_API_KEY ?? 'PASSWORD_OF_AKAKAKA',
      smtpHost: env.SMTP_HOST ?? 'localhost',
      smtpPort: parseInt(env.SMTP_PORT ?? '587', 10),
    },
    policy: {
      defaultExpiryHours: parseInt(env.INVITE_EXPIRY_HOURS ?? '72', 10),
      maxResendAttempts: parseInt(env.MAX_RESEND_ATTEMPTS ?? '3', 10),
      appBaseUrl: env.APP_BASE_URL ?? 'https://app.example.com',
    },
    rabbitmq: {
      url: env.RABBITMQ_URL || undefined,
      bulkInvitationsQueue: env.BULK_INVITATIONS_QUEUE ?? 'bulk-invitations',
      prefetch: parseInt(env.BULK_CONSUMER_PREFETCH ?? '1', 10),
      initialConnectRetries: parseInt(env.RABBITMQ_INITIAL_CONNECT_RETRIES ?? '5', 10),
    },
    bulk: {
      maxInvitations: parseInt(env.BULK_MAX_INVITATIONS ?? '5000', 10),
      batchSize: parseInt(env.BULK_BATCH_SIZE ?? '50', 10),
    },
    auth: {
      jwtSecret: env.AUTH_JWT_SECRET || undefined,
      jwksUrl: env.AUTH_JWKS_URL || undefined,
      issuer: env.AUTH_JWT_ISSUER || undefined,
      audience: env.AUTH_JWT_AUDIENCE || undefined,
      algorithm: env.AUTH_JWT_ALGORITHM || undefined,
      rolesClaim: env.AUTH_ROLES_CLAIM || 'roles',
      clockToleranceSeconds: parseInt(env.AUTH_CLOCK_TOLERANCE_SECONDS ?? '30', 10),
    },
    fcm: {
      projectId: env.FCM_PROJECT_ID ?? 'mock-fcm-project',
    },
    reminders: {
      delayHours: parseFloat(env.INVITE_REMINDER_DELAY_HOURS ?? '48'),
      pollIntervalMs: parseInt(env.REMINDER_POLL_INTERVAL_MS ?? '60000', 10),
      concurrency: parseInt(env.REMINDER_CONCURRENCY ?? '50', 10),
      maxAttempts: parseInt(env.REMINDER_MAX_ATTEMPTS ?? '3', 10),
      retryBaseDelayMs: parseInt(env.REMINDER_RETRY_BASE_DELAY_MS ?? '300000', 10),
    },
    shutdown: {
      timeoutMs: parseInt(env.SHUTDOWN_TIMEOUT_MS ?? '5000', 10),
    },
  };
}

export const config = loadConfig();
