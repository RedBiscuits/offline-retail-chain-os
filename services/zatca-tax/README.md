# ZATCA Phase 2 Tax Invoicing & Fatoora Reporting Service (`zatca-tax-service`)

Backend microservice for Kingdom of Saudi Arabia (KSA) **ZATCA Phase 2 (Fatoora)** electronic invoicing, supporting Simplified Tax Invoices (`0200000` / `388`), Simplified Credit Notes (`381`), and Simplified Debit Notes (`383`).

---

## Core Capabilities

1. **KSA Taxpayer & EGS Unit Management (`/api/v1/taxpayers`)**
   - Enforces KSA 15-digit VAT Registration Number format (`3.............3`) and Commercial Registration Number (`CRN`).
   - Manages Cryptographic Stamp Identifiers (`CSID`), `secp256k1` ECDSA keypairs, and multi-branch E-Invoice Generation Solution (`EGS`) POS/API devices.
2. **KSA Value Added Tax (VAT) Engine (`src/services/TaxCalculationEngine.ts`)**
   - Integer SAR Halala precision (`1 SAR = 100 halalas`).
   - Supports KSA VAT Categories:
     - `S`: Standard Rate (`15.00%` / `1500 bps`)
     - `Z`: Zero-Rated (`0.00%` — requires official `VATEX-SA-32`, `VATEX-SA-33`, `VATEX-SA-34-1`, `VATEX-SA-EDU`, or `VATEX-SA-HEA` exemption code)
     - `E`: Exempt (`0.00%` — requires `VATEX-SA-29`, `VATEX-SA-29-7`, or `VATEX-SA-30` exemption code)
     - `O`: Out of Scope (`0.00%` — `VATEX-SA-OOS`)
   - Supports both line-item discounts and document-level allowances (`documentAllowanceHalalas`).
3. **Cryptographic Hash Chain & Stamping (`src/services/ZatcaCryptoService.ts`)**
   - Maintains sequential Invoice Counter Values (`ICV`) and links each issued document's `previous_invoice_hash` (`PIH`) to the preceding document's SHA-256 digest (anchored at `SHA256("0")` for `ICV = 1`).
   - Signs invoice digests using `secp256k1` ECDSA-SHA256 and encodes ZATCA Tag-Length-Value (TLV) Base64 QR payloads.
4. **UBL 2.1 XML & PDF Invoice Generation (`UblXmlBuilder.ts` & `PdfInvoiceGenerator.ts`)**
   - Generates OASIS UBL 2.1 XML (`reporting:1.0` profile) with embedded `ICV`, `PIH`, and `QR` document references.
   - Renders printable A4 KSA Tax Invoices, Credit Notes, and Debit Notes via `pdfkit` with SHA-256 artifact checksums (`X-Content-SHA256`).
5. **ZATCA Fatoora Reporting Pipeline (`src/services/ReportingService.ts`)**
   - Submits issued B2C documents to the Fatoora reporting gateway, recording `REPORTED` (`200`), `REPORTED_WITH_WARNINGS` (`202`), `REJECTED` (`4xx`), and `TRANSIENT_ERROR` (`5xx`) outcomes in `zatca_submission_logs`.

---

## Documentation
- [System Architecture & Data Model](docs/ARCHITECTURE.md)
- [ZATCA Phase 2 Business & Cryptographic Rules](docs/ZATCA_PHASE2_SPEC.md)

---

## REST API Reference

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/v1/taxpayers` | Register a KSA taxpayer (`3...3` 15-digit VAT number) |
| `GET` | `/api/v1/taxpayers` | List registered taxpayers |
| `GET` | `/api/v1/taxpayers/:id` | Get taxpayer profile & current `last_icv` / `last_invoice_hash` |
| `POST` | `/api/v1/taxpayers/:id/egs-devices` | Register an EGS POS/API terminal for a taxpayer branch |
| `GET` | `/api/v1/taxpayers/:id/egs-devices` | List EGS terminals registered under a taxpayer |
| `GET` | `/api/v1/taxpayers/:id/compliance-summary` | Get invoice status counts, `lastIcv`, and cumulative SAR totals |
| `POST` | `/api/v1/invoices` | Create a `DRAFT` B2C invoice with line items |
| `GET` | `/api/v1/invoices` | List invoices (filter by `taxpayerId`, `status`, `invoiceTypeCode`) |
| `GET` | `/api/v1/invoices/:id` | Retrieve invoice details and line items |
| `PATCH` | `/api/v1/invoices/:id` | Update customer details, payment means, or lines on a `DRAFT` invoice |
| `DELETE` | `/api/v1/invoices/:id` | Delete a `DRAFT` invoice |
| `POST` | `/api/v1/invoices/:id/issue` | Issue a `DRAFT` invoice (`ICV`, `PIH`, SHA-256 hash, ECDSA stamp, TLV QR, UBL XML) |
| `POST` | `/api/v1/invoices/:id/credit-notes` | Create and issue a Simplified Credit Note (`381`) |
| `POST` | `/api/v1/invoices/:id/debit-notes` | Create and issue a Simplified Debit Note (`383`) |
| `GET` | `/api/v1/invoices/:id/xml` | Download the UBL 2.1 XML document (`application/xml`) |
| `GET` | `/api/v1/invoices/:id/pdf` | Render and stream the official KSA Tax Invoice PDF (`application/pdf`) |
| `POST` | `/api/v1/invoices/:id/report` | Report an issued B2C document to the ZATCA Fatoora gateway |
| `GET` | `/api/v1/invoices/:id/submissions` | List Fatoora gateway submission attempts and responses |

---

## Development & Verification
```bash
npm install
npm run lint
npm run typecheck
npm run build
npm test
```
