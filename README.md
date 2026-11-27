# Offline-First Multi-Branch Retail Chain OS

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE.md)

An offline-first multi-branch retail operating system simulating 8 store POS registers with local embedded persistence, PN-Counter CRDT inventory convergence, ZATCA Phase 2 `ICV`/`PIH` invoice hash-chaining, HyperPay deferred capture, multi-channel digital receipts, and central double-entry HQ accounting.

## Monorepo Architecture

- **`services/pos-sync-core`** — Offline-first branch POS register engine (`branch-01`..`branch-08`), split-tender checkout validation, local ZATCA `ICV`/`PIH` SHA-256 hash chaining, PN-Counter inventory replication, and fault-injecting network partition proxy.
- **`services/wallet-ledger`** — Central double-entry accounting, multi-currency minor-unit conservation, and branch settlement journals.
- **`services/zatca-tax`** — KSA ZATCA Fatoora Phase 2 e-invoicing (`388`/`381`/`383`), UBL 2.1 XML builder, ECDSA secp256k1 signing, and PDF/A-3 receipt rendering.
- **`services/hyperpay-gateway`** — OPPWA payment gateway, AES-256-GCM card vault, transactional outbox, and sliding-window circuit breaker.
- **`services/invitation-service`** — Multi-channel digital receipt delivery and store manager alerts across Email, SMS, WhatsApp, and Push.
- **`apps/pos-and-hq`** — Local POS register & Head-Office Control Room dashboard displaying live branch online/partitioned status, queued receipts, and inventory convergence.

## Offline Verification

```bash
npm run lint
npm run typecheck
npm run build
npm test
```

## License

Licensed under the [MIT License](./LICENSE.md).
