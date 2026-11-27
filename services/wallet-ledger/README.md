# Multi-Currency Wallet & Double-Entry Ledger Engine

A transactional, multi-currency digital wallet on a double-entry ledger: P2P transfers with integer fee and FX pricing, an AML escrow saga, bank withdrawals with webhook reconciliation, database-enforced ledger integrity, and an automated audit and self-healing reconciliation pipeline over RabbitMQ. It is protected by verified bearer tokens, with per-wallet authorization.

- **[Business rules](docs/BUSINESS_RULES.md):** what the system guarantees, and which tests prove each guarantee.
- **[Integration guide](docs/INTEGRATION_GUIDE.md):** authentication, endpoints, error codes, bank webhooks, ledger events, configuration, runbook.

## Tech stack

- **Runtime:** Node.js (≥ 20.19 or ≥ 22.12) and TypeScript
- **Web framework:** Fastify
- **Validation:** Zod
- **Auth:** `jose` (JWT verification)
- **Database:** PostgreSQL, via the embedded PGlite sandbox engine (`pg`-compatible)
- **Cache / dedupe:** Redis (`ioredis`; sandbox uses `ioredis-mock`)
- **Messaging:** RabbitMQ via `amqplib` (sandbox uses the in-process `@onify/fake-amqplib`)
- **Tooling:** Vitest, ESLint with typescript-eslint

## Quick start

```bash
npm install
cp .env.example .env             # set AUTH_JWT_SECRET (>= 32 bytes)
npm run dev                      # API + worker; seeds the in-memory sandbox DB at boot:
                                 # alice/bob USD 100, carol EUR 100, dave JPY 15,000 + system accounts

TOKEN=$(npm run -s token:mint -- --sub user_alice --roles user)
curl -s localhost:3002/wallets/wallet_alice -H "Authorization: Bearer $TOKEN"
```

| Script | Purpose |
|---|---|
| `npm test` | full test suite |
| `npm run lint` / `npm run typecheck` | static checks |
| `npm run check` | typecheck, then lint, then tests |
| `npm run token:mint -- --sub <owner> --roles user,admin,payout_webhook` | development token (refuses in production) |

## Architecture at a glance

```
HTTP (Fastify) -- installAuth: every route declares public | authenticated | admin | payout_webhook
   |
   +- WalletService / TransferSagaService / PayoutWebhookService   (one DB transaction per operation)
   |     +- money engine (src/money): bigint fees (bps), scaled-integer FX, banker's rounding, balanced journals
   |     +- locks: saga/payout row -> user+escrow wallets (sorted, FOR UPDATE) -> sharded buckets (sorted)
   |     +- ownership (IDOR) checks on the locked row; frozen-wallet guard -> 409 + self-healing event
   |
   +- PostgreSQL, enforced at COMMIT:
   |     O(1) balance = running-total sync; per-currency journal balance; append-only ledger;
   |     sign rules; sharded buckets for fee / FX pool / clearing accounts (no hot rows)
   |
   +- LedgerAuditService (admin): paged full recount -> events (queue-aware backpressure)
         |
         v  RabbitMQ: confirms, bounded pending ledger, atomic reconnect, TTL retry tiers, DLQ
      LedgerReconciliationService (worker): lock -> verify ledger -> rebuild caches -> log
```

## Project layout

```
src/
  api/          routes, each with an explicit access policy
  auth/         principal and roles, JWT verification, route policy hooks
  money/        integer money engine (pure functions)
  services/     wallet, transfer saga, webhooks, audit, reconciliation, ledger writer
  messaging/    AmqpEventBus (confirms, re-publishing), RecoveringConnection (atomic reconnect)
  db/           schema.sql (tables, triggers, seed), PGlite sandbox pool
  scripts/      mint-token
__tests__/      one suite per concern, plus helpers/ (auth, broker harness, event waits)
docs/           BUSINESS_RULES.md, INTEGRATION_GUIDE.md
```

## Sandbox notes

- **The sandbox database is in-memory, per process.** The server creates and seeds its own schema at boot (`DB_SEED_ON_START`, default `true`). `npm run db:seed` only exercises the seed in a throwaway instance; it cannot populate a running server.
- **PGlite is single-connection.** The sandbox pool serializes transactions, so row-lock contention and deadlocks cannot physically occur here. Lock ordering is therefore verified structurally (the order of `FOR UPDATE` statements, sorted journal lines, the bucket distribution), and production behaviour relies on real PostgreSQL honouring those locks.
- **The fake broker differs from RabbitMQ in three ways:**
  - On overflow it evicts the oldest message instead of honouring `x-overflow=reject-publish`, and counts unacked deliveries toward `x-max-length`.
  - It expires TTL messages lazily.
  - It drops all state when its last connection closes.

  The audit's conservative headroom keeps it from ever overflowing the queue, and the tests model RabbitMQ's behaviour explicitly where those differences matter. Use `EVENT_BUS_DRIVER=amqp` with a real RabbitMQ beyond local development.

## Known limitations

- **Idempotency keys:** `idempotencyKey` on withdrawals is stored but not enforced. A client retry can create a second payout.
- **Event durability:** the pending-publish ledger lives in memory. Events lost in a process crash are recovered by detection: the write guard re-fires on the next request, and the periodic audit re-detects. A transactional outbox table would make them durable.
- **Identity provider:** none is included. Tokens are verified, not issued (apart from the development mint script).
- **Shard count:** it is fixed when an account is created.
