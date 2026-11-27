# Invitation & User Notification Service

A modular, extensible backend microservice built with **Node.js**, **Fastify 5**, and **TypeScript** (native ES Modules). It handles multi-channel invitation dispatching, token lifecycle management, delivery audit trails, scheduled FCM reminders, and pluggable notification strategies (Email Factory with SendGrid/SMTP strategies, Twilio SMS Facade, WhatsApp Cloud API Facade, and FCM Push Facade).

---

## 🏛️ Architecture & Design Patterns

```
                                  ┌────────────────────────┐
                                  │   Fastify HTTP Layer   │
                                  │ (/api/v1/invitations)  │
                                  └───────────┬────────────┘
                                              │
                                              ▼
                                  ┌────────────────────────┐
                                  │   InvitationService    │
                                  └─┬─────────┬──────────┬─┘
                                    │         │          │
            ┌───────────────────────┘         │          └───────────────────────┐
            ▼                                 ▼                                  ▼
 ┌──────────────────────┐         ┌──────────────────────┐           ┌──────────────────────┐
 │  EmailProviderFactory│         │    TwilioSmsFacade   │           │ InMemoryInvitation   │
 ├──────────────────────┤         ├──────────────────────┤           │        Store         │
 │ • SendgridStrategy   │         │ • E.164 Validation   │           ├──────────────────────┤
 │ • SmtpStrategy       │         │ • Message Dispatch   │           │ • Invitations Map    │
 │ • Custom Extensible  │         │ • Mock Recipient Sim │           │ • Token Lookup Index │
 └──────────────────────┘         └──────────────────────┘           │ • Audit Logs Table   │
                                                                     └──────────────────────┘
```

1. **Strategy Pattern (`IEmailStrategy`)**: Email dispatching is abstracted behind `IEmailStrategy`. Built-in strategies include `SendgridEmailStrategy` and `SmtpEmailStrategy`.
2. **Factory Pattern (`EmailProviderFactory`)**: Instantiates and selects the appropriate email strategy dynamically based on configuration or tenant settings, with a registration API for custom providers.
3. **Facade Pattern (`TwilioSmsFacade`)**: Enforces E.164 phone number formatting and encapsulates SMS dispatch logic and simulated delivery status handling.
   **Facade Pattern (`WhatsAppCloudFacade`)**: Normalizes phone numbers to E.164 (stripping spaces, dashes, dots, parentheses), sanitizes template parameters, and builds WhatsApp Business Cloud API template messages with interactive buttons. Network I/O is delegated to a pluggable `WhatsAppTransport` (defaults to the in-memory `MockWhatsAppTransport`).
4. **Audit & Traceability (`AuditService`)**: Automatically captures delivery timestamps, provider transaction IDs, and channel outcomes per invitation attempt.
5. **Decoupled In-Memory Storage (`IInvitationStore`)**: Zero-dependency in-memory repository allowing full state persistence and queryability without requiring external database or Docker daemons in local and CI environments.

---

## 🚀 Getting Started

### Prerequisites
- Node.js >= 20.0.0
- npm >= 10.0.0

### Installation
```bash
npm install
```

### Running Tests
Execute the comprehensive unit and integration test suite:
```bash
npm test
```
No external services are needed: RabbitMQ integration tests run the real `AmqpMessageBroker` against [`@onify/fake-amqplib`](https://www.npmjs.com/package/@onify/fake-amqplib) through a small shim (`__tests__/helpers/fake-rabbitmq.ts`) that adds amqplib 2.x connection-recovery behaviour.

### Type Checking & Linting
```bash
npm run check-types   # type-checks src/ and __tests__/
npm run lint
```

### Production Compilation
```bash
npm run build
npm start
```

---

## 📡 REST API Reference

### Health Check
- **`GET /health`**
  - Returns service status and current timestamp.

### Invitations

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/v1/invitations` | Creates and dispatches an invitation via configured channels |
| `GET` | `/api/v1/invitations` | Lists invitations with optional query filters (`organizationId`, `status`) |
| `GET` | `/api/v1/invitations/:id` | Retrieves invitation details by ID (automatically computes expiration) |
| `POST` | `/api/v1/invitations/:id/resend` | Re-dispatches invitation (enforces max resend threshold) |
| `POST` | `/api/v1/invitations/accept` | Accepts invitation via `{ "token": "..." }` |
| `DELETE` | `/api/v1/invitations/:id` | 🔒 Revokes an active invitation (`invitations:revoke`) |
| `GET` | `/api/v1/invitations/:id/logs` | Retrieves full delivery audit logs for an invitation |
| `POST` | `/api/v1/invitations/bulk` | 🔒 Queues up to 5000 invitations for async processing (`invitations:bulk:create`) |
| `GET` | `/api/v1/invitations/bulk/:bulkId` | 🔒 Bulk job progress, counts and per-item failures (`invitations:bulk:read`) |

🔒 = requires a JWT bearer token with the listed permission (see [Authentication & Authorization](#-authentication--authorization)).

#### Example: Create Invitation
```bash
POST /api/v1/invitations
Content-Type: application/json

{
  "recipient": {
    "email": "email@example.com",
    "phoneNumber": "+14155552671",
    "name": "Sarah Connor"
  },
  "metadata": {
    "inviterId": "usr_techlead_42",
    "inviterName": "John Connor",
    "organizationId": "resistance-hq",
    "role": "Security Specialist",
    "customMessage": "Welcome to the team!"
  },
  "channels": ["EMAIL", "SMS"],
  "expiryHours": 72
}
```

Supported channels: `EMAIL`, `SMS`, `WHATSAPP`. When `channels` is omitted, they are inferred from the recipient (`email` → `EMAIL`, `phoneNumber` → `SMS`). `WHATSAPP` is **opt-in only** and must be requested explicitly, since Meta requires recipients to have opted in to business-initiated WhatsApp messages.

---

## 💬 WhatsApp Channel

WhatsApp invitations are sent as a **pre-approved template message** (required by Meta for business-initiated conversations). The following template must be registered in WhatsApp Manager under `WHATSAPP_TEMPLATE_NAME` / `WHATSAPP_TEMPLATE_LANGUAGE`, with components in this exact order:

| Component | Content |
|---|---|
| Body | `Hi {{1}}, {{2}} has invited you to join {{3}} as {{4}}.` — recipient name (or "there"), inviter name, organization, role |
| Button 0 — URL | "Accept Invitation" → `{APP_BASE_URL}/invitations/accept?token={{1}}` (dynamic suffix = invitation token) |
| Button 1 — Quick reply | "Decline" — payload `INVITATION_DECLINE:<invitationId>` |

Behaviour:
- Phone numbers must include a `+` country code; separators are stripped (`+1 (415) 555-2671` → `14155552671`). Invalid numbers fail without calling the transport.
- Newlines, tabs, and repeated spaces in body parameters are collapsed (the Cloud API rejects them).
- Every attempt (success or failure) is recorded in the delivery audit log with channel `WHATSAPP` and provider `whatsapp-cloud`.
- `MockWhatsAppTransport` simulates an undeliverable recipient (Cloud API error `#131026`) for numbers ending in `000000`.

> **Note:** Quick-reply taps are delivered by Meta to a webhook. This service does not yet expose a webhook endpoint, so "Decline" taps are not processed.

---

## 📦 Bulk Invitations (RabbitMQ)

Admins can submit up to **5000** invitations in one request. The API validates the payload, records a bulk job, and publishes it to the `bulk-invitations` queue as **batch messages of 50**; an in-process consumer creates and dispatches them asynchronously.

```
POST /bulk ──► BulkInvitationService ──► RabbitMQ "bulk-invitations" ──► BulkInvitationConsumer ──► InvitationService
   202 + job    (1 message / 50 items,       (durable, DLQ:                (50 concurrent, ack          (channels +
               publisher confirms)            bulk-invitations.dlq)          after the batch)              audit log)
```

```bash
POST /api/v1/invitations/bulk
{ "invitations": [ { "recipient": {...}, "metadata": {...}, "channels": ["EMAIL"] }, ... ] }

→ 202 Accepted, Location: /api/v1/invitations/bulk/blk_...
{ "data": { "id": "blk_...", "status": "QUEUED", "totalItems": 120, "totalBatches": 3, ... } }
```

Poll `GET /api/v1/invitations/bulk/:bulkId` for `status` (`QUEUED` → `PROCESSING` → `COMPLETED` | `COMPLETED_WITH_ERRORS`, or `FAILED` if enqueueing failed), `processedItems`, `succeededItems`, `failedItems` and `failures` (`{ index, error, invitationId? }`).

**Validation.** Requests with more than 5000 items, no items, or items that are not objects with `recipient` and `metadata` objects are rejected with `400`. Per-item business rules (e.g. missing email/phone) are checked during processing and reported as item failures, so one bad row does not reject the whole upload.

**Delivery semantics**
- A message is **acked only after all of its invitations were processed** and recorded on the job.
- Item-level failures (validation, undeliverable recipient) are recorded on the job; the message is still acked.
- Malformed messages and batches for unknown jobs are **dead-lettered** to `bulk-invitations.dlq`.
- Unexpected errors (e.g. job store failure) are requeued **once**, then dead-lettered.
- Delivery is at-least-once; redelivered messages skip items already recorded on the job. A crash between sending an invitation and recording it can still re-send that single invitation.
- On shutdown the consumer stops taking messages and waits for in-flight batches to finish and ack; unprocessed batches stay queued (see [Graceful Shutdown](#-graceful-shutdown)).
- The connection uses amqplib's automatic recovery: topology and consumers are re-created on reconnect. Startup fails fast if RabbitMQ is unreachable after `RABBITMQ_INITIAL_CONNECT_RETRIES`.

> ⚠️ **Single-instance only for now.** Invitations and bulk jobs are stored in memory, so the consumer must run in the same process as the API that accepted the submission. With multiple replicas, batches would reach instances that do not know the job (and be dead-lettered). Move both stores to a shared database before scaling out.
>

Without `RABBITMQ_URL` the service starts normally and the bulk endpoints return `503`.

---

## 🔒 Concurrency & State Transitions

Admin actions (resend, revoke) and recipient actions (accept) can race. Every state change is an **atomic check-and-set**:

- Each invitation carries a `version`. The store's only write operation is `compareAndSet(expectedVersion, next)`, which succeeds only if nobody wrote in between (SQL: `UPDATE ... WHERE id = $1 AND version = $2`). `insert` never overwrites an existing id or token.
- `InvitationService` loads the latest state, validates the transition, and writes against that version. On a lost race it **re-validates against the new state** (it does not blindly retry), and after 5 conflicting attempts it answers `409`.
- Guards use the *effective* status: a non-final invitation past `expiresAt` counts as `EXPIRED` even before that is persisted.

| Action | Allowed from | Otherwise |
|---|---|---|
| accept | `PENDING`, `SENT`, `DELIVERED`, `FAILED` | `409` (already accepted / revoked / expired) |
| revoke | any except `ACCEPTED` | `409` if accepted; repeated revokes are idempotent (first `revokedBy` kept) |
| resend | `PENDING`, `SENT`, `DELIVERED`, `FAILED`, below `MAX_RESEND_ATTEMPTS` | `409` (accepted / revoked / expired / limit reached) |

Resend reserves its slot atomically *before* dispatching, so concurrent resends can never exceed the limit. After dispatching, both creation and resend only move the status forward if it did not change meanwhile, so an acceptance or revocation during dispatch is never overwritten with `SENT`.

---

## 🛑 Graceful Shutdown

On `SIGTERM` or `SIGINT` the service shuts down in this order, each step bounded by `SHUTDOWN_TIMEOUT_MS` (default 5 s):

1. **Stop accepting new requests.** The listening socket closes, idle keep-alive connections are dropped, any new request on an open connection gets `503` + `Connection: close`, and in-flight responses close their connection.
2. **Drain the bulk consumer.** It stops consuming and waits for in-flight batches to finish and ack; messages not yet started stay in RabbitMQ for the next instance.
3. **Stop the notification scheduler.** Polling stops and any in-flight reminder run completes.
4. **Close Fastify.** Waits for in-flight HTTP requests, then runs close hooks.
5. **Close the RabbitMQ connection.**

A step that fails or exceeds its timeout is logged and the remaining steps still run. The process exits `0` if every step completed, `1` otherwise. A second signal during shutdown forces an immediate exit.

---

## ⏰ Invitation Reminders (FCM)

Recipients who have not accepted an invitation **48 hours** after it was created receive a push notification through Firebase Cloud Messaging (HTTP v1 API, `FcmPushFacade`).

- On creation, a reminder job `invitation-reminder:<invitationId>` is stored with `runAt = createdAt + 48h`, if the recipient has an `fcmToken`, the invitation was sent, and it does not expire first.
- On **acceptance** or **revocation**, the job is cancelled and deleted.
- When the job comes due, the invitation is re-checked: the push is sent only if it is still `SENT`/`DELIVERED` and unexpired; otherwise the reminder is discarded. Every push attempt is written to the delivery audit log (channel `FCM`).
- `NotificationScheduler` polls the job store (`REMINDER_POLL_INTERVAL_MS`), runs due jobs with bounded concurrency, and deletes finished jobs. Retryable FCM failures (`UNAVAILABLE`, `INTERNAL`, `QUOTA_EXCEEDED`, network errors) are retried with exponential backoff up to `REMINDER_MAX_ATTEMPTS`; permanent ones (e.g. `UNREGISTERED`) are not.
- Scheduling/cancellation failures are logged and never fail the invitation request.

```json
"recipient": { "email": "email@example.com", "fcmToken": "<FCM registration token of the recipient's app>" }
```

> ⚠️ Jobs live in the in-memory `InMemoryScheduledJobStore`, like the other stores: pending reminders are lost on restart. Implement `IScheduledJobStore` on a database (with an atomic `claimDue`) before relying on reminders in production. The default `MockFcmTransport` records pushes instead of calling FCM; a real transport (OAuth2 service-account auth against `fcm.googleapis.com`) still needs to be plugged in.

---

## 🔐 Authentication & Authorization

Admin actions (revoking invitations, bulk submissions) require `Authorization: Bearer <JWT>`. Tokens are issued by your identity provider; this service only verifies them (`src/auth/`).

**Verification** (via [`jose`](https://github.com/panva/jose)): signature with exactly one pinned algorithm (`alg: none` and algorithm confusion are rejected), `iss` and `aud` must match, `exp` and `sub` are required, `nbf` is honoured (with `AUTH_CLOCK_TOLERANCE_SECONDS`). Keys come from either:
- `AUTH_JWT_SECRET`: shared HMAC secret (HS256 by default, ≥ 32 characters), or
- `AUTH_JWKS_URL`: the IdP's JWKS endpoint (RS256 by default; https required except for localhost), e.g. Auth0, Keycloak, Cognito, Entra ID.

**Authorization.** Each protected route requires a permission. A user has a permission when:
- a role in the roles claim (`AUTH_ROLES_CLAIM`, default `roles`; dotted paths such as `realm_access.roles` and namespaced claims are supported) grants it (`admin` grants all), or
- the token's `scope` / `scp` contains the permission itself (for service-to-service clients).

| Permission | Route |
|---|---|
| `invitations:revoke` | `DELETE /api/v1/invitations/:id` |
| `invitations:bulk:create` | `POST /api/v1/invitations/bulk` |
| `invitations:bulk:read` | `GET /api/v1/invitations/bulk/:bulkId` |

**Responses** (RFC 6750): `401` with `WWW-Authenticate: Bearer ... error="invalid_token"` for missing/invalid/expired tokens; `403` with `error="insufficient_scope"` when the permission is missing; `503` when auth is not configured or the JWKS endpoint is unreachable. Authentication runs in `onRequest`, before the body is parsed, so rejected callers never get their payload parsed. Rejections of requests that carry a body are also sent with `Connection: close`, so the server stops receiving the upload instead of draining it over a keep-alive connection. Rejection reasons are logged server-side; tokens are never logged.

**Fail-closed configuration.** With neither `AUTH_JWT_SECRET` nor `AUTH_JWKS_URL`, the service starts but protected routes return `503`. A partial or unsafe configuration (missing issuer/audience, both key sources, weak secret, HS algorithm with JWKS, ...) prevents startup.

**Audit.** Revoked invitations record `revokedBy` (token `sub`) and `revokedAt`; bulk jobs record `submittedBy`.

> ⚠️ Authorization is **not tenant-scoped** yet: any holder of `invitations:revoke` can revoke invitations of any organization. Other invitation endpoints (create, list, get, resend, logs) remain public.

---

## ⚙️ Configuration & Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | Bind address |
| `EMAIL_PROVIDER` | `sendgrid` | Default email strategy (`sendgrid` \| `smtp`) |
| `EMAIL_FROM` | `email@example.com` | Outgoing sender email address |
| `TWILIO_ACCOUNT_SID` | `AC_mock_twilio_account_sid_12345` | Twilio Account SID |
| `TWILIO_FROM_NUMBER` | `+15550199000` | Default Twilio SMS sender number |
| `TWILIO_MOCK_MODE` | `true` | When true, logs messages in-memory without calling Twilio API |
| `WHATSAPP_PHONE_NUMBER_ID` | `mock_whatsapp_phone_number_id` | WhatsApp Business sender phone number ID |
| `WHATSAPP_TEMPLATE_NAME` | `invitation_v1` | Approved invitation template name |
| `WHATSAPP_TEMPLATE_LANGUAGE` | `en_US` | Template language code |
| `RABBITMQ_URL` | _(unset)_ | AMQP URL, e.g. `amqp://user:pass@rabbitmq:5672`. Unset disables bulk invitations |
| `BULK_INVITATIONS_QUEUE` | `bulk-invitations` | Queue name (dead-letter queue: `<name>.dlq`) |
| `BULK_CONSUMER_PREFETCH` | `1` | Batch messages processed concurrently per consumer (each up to `BULK_BATCH_SIZE` sends) |
| `RABBITMQ_INITIAL_CONNECT_RETRIES` | `5` | Startup connection retries before failing |
| `BULK_MAX_INVITATIONS` | `5000` | Maximum invitations per bulk submission |
| `BULK_BATCH_SIZE` | `50` | Invitations per queue message, processed concurrently |
| `AUTH_JWT_SECRET` | _(unset)_ | HMAC secret (≥ 32 chars) for HS* tokens. Mutually exclusive with `AUTH_JWKS_URL` |
| `AUTH_JWKS_URL` | _(unset)_ | IdP JWKS endpoint for asymmetric tokens |
| `AUTH_JWT_ISSUER` | _(unset)_ | Required `iss`; mandatory when auth is configured |
| `AUTH_JWT_AUDIENCE` | _(unset)_ | Required `aud`; mandatory when auth is configured |
| `AUTH_JWT_ALGORITHM` | `HS256` / `RS256` | The single accepted signing algorithm |
| `AUTH_ROLES_CLAIM` | `roles` | Claim (or dotted path) holding user roles |
| `AUTH_CLOCK_TOLERANCE_SECONDS` | `30` | Allowed clock skew for `exp` / `nbf` |
| `FCM_PROJECT_ID` | `mock-fcm-project` | Firebase project ID for FCM HTTP v1 |
| `INVITE_REMINDER_DELAY_HOURS` | `48` | Hours after creation before an unaccepted invitation gets a push reminder |
| `REMINDER_POLL_INTERVAL_MS` | `60000` | How often the scheduler checks for due reminders |
| `REMINDER_CONCURRENCY` | `50` | Reminders sent concurrently |
| `REMINDER_MAX_ATTEMPTS` | `3` | Attempts for retryable push failures |
| `REMINDER_RETRY_BASE_DELAY_MS` | `300000` | First retry delay (doubles per attempt) |
| `SHUTDOWN_TIMEOUT_MS` | `5000` | Upper bound for each graceful-shutdown step |
| `INVITE_EXPIRY_HOURS` | `72` | Default invitation validity duration |
| `MAX_RESEND_ATTEMPTS` | `3` | Maximum allowed resends before blocking |
