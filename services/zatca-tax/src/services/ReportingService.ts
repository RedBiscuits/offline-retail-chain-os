import type { PGlite } from '@electric-sql/pglite';
import { v4 as uuidv4 } from 'uuid';
import { InvoiceService } from './InvoiceService';
import { InvoiceWithLines, SubmissionLogRecord } from '../types/zatca';

export interface ZatcaGatewayResponse {
  httpStatus: number;
  reportingStatus: 'REPORTED' | 'NOT_REPORTED';
  validationResults: {
    status: 'PASS' | 'WARNING' | 'ERROR';
    warningMessages: Array<{ code: string; message: string }>;
    errorMessages: Array<{ code: string; message: string }>;
  };
}

export type ZatcaPortalTransport = (payload: {
  invoiceHash: string;
  uuid: string;
  invoice: string;
}) => Promise<ZatcaGatewayResponse>;

export class ReportingService {
  private transport: ZatcaPortalTransport;

  constructor(
    private readonly db: PGlite,
    private readonly invoiceService: InvoiceService,
    customTransport?: ZatcaPortalTransport
  ) {
    this.transport = customTransport ?? ReportingService.defaultPortalTransport;
  }

  setTransport(transport: ZatcaPortalTransport): void {
    this.transport = transport;
  }

  static async defaultPortalTransport(payload: {
    invoiceHash: string;
    uuid: string;
    invoice: string;
  }): Promise<ZatcaGatewayResponse> {
    if (!payload.invoiceHash || !payload.uuid || !payload.invoice) {
      return {
        httpStatus: 400,
        reportingStatus: 'NOT_REPORTED',
        validationResults: {
          status: 'ERROR',
          warningMessages: [],
          errorMessages: [{ code: 'BR-KSA-01', message: 'Missing UUID, InvoiceHash, or UBL payload' }],
        },
      };
    }

    return {
      httpStatus: 200,
      reportingStatus: 'REPORTED',
      validationResults: {
        status: 'PASS',
        warningMessages: [],
        errorMessages: [],
      },
    };
  }

  async reportSimplifiedInvoice(invoiceId: string): Promise<InvoiceWithLines> {
    const invoice = await this.invoiceService.getInvoice(invoiceId);
    if (invoice.status === 'DRAFT') {
      throw new Error('CANNOT_REPORT_DRAFT_INVOICE');
    }

    const requestPayload = {
      invoiceHash: invoice.invoice_hash!,
      uuid: invoice.uuid,
      invoice: invoice.xml_ubl_base64 || Buffer.from(JSON.stringify(invoice)).toString('base64'),
    };

    const countRes = await this.db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM zatca_submission_logs WHERE invoice_id = $1`,
      [invoiceId]
    );
    const attemptNumber = parseInt(countRes.rows[0]?.cnt || '0', 10) + 1;

    const gatewayRes = await this.transport(requestPayload);

    let outcome: 'REPORTED' | 'REPORTED_WITH_WARNINGS' | 'REJECTED' | 'TRANSIENT_ERROR' = 'REPORTED';
    let nextStatus: 'REPORTED' | 'REPORTED_WITH_WARNINGS' | 'REJECTED' = 'REPORTED';

    if (gatewayRes.httpStatus === 202 || gatewayRes.validationResults.warningMessages.length > 0) {
      outcome = 'REPORTED_WITH_WARNINGS';
      nextStatus = 'REPORTED_WITH_WARNINGS';
    } else if (gatewayRes.httpStatus >= 400 && gatewayRes.httpStatus < 500) {
      outcome = 'REJECTED';
      nextStatus = 'REJECTED';
    } else if (gatewayRes.httpStatus >= 500) {
      outcome = 'TRANSIENT_ERROR';
    }

    await this.db.query(
      `INSERT INTO zatca_submission_logs (
        id, invoice_id, attempt_number, submission_type, request_payload, http_status, response_body, outcome
      ) VALUES ($1, $2, $3, 'REPORTING', $4::jsonb, $5, $6::jsonb, $7)`,
      [
        `sub_${uuidv4()}`,
        invoiceId,
        attemptNumber,
        JSON.stringify(requestPayload),
        gatewayRes.httpStatus,
        JSON.stringify(gatewayRes),
        outcome,
      ]
    );

    if (outcome !== 'TRANSIENT_ERROR') {
      await this.db.query(
        `UPDATE invoices SET
          status = $2,
          zatca_reporting_status = $3,
          zatca_warnings = $4::jsonb,
          zatca_errors = $5::jsonb,
          zatca_reported_at = NOW()
         WHERE id = $1`,
        [
          invoiceId,
          nextStatus,
          gatewayRes.reportingStatus,
          JSON.stringify(gatewayRes.validationResults.warningMessages),
          JSON.stringify(gatewayRes.validationResults.errorMessages),
        ]
      );
    }

    return this.invoiceService.getInvoice(invoiceId);
  }

  async listSubmissionLogs(invoiceId: string): Promise<SubmissionLogRecord[]> {
    await this.invoiceService.getInvoice(invoiceId);
    const res = await this.db.query<SubmissionLogRecord>(
      `SELECT * FROM zatca_submission_logs WHERE invoice_id = $1 ORDER BY attempt_number ASC`,
      [invoiceId]
    );
    return res.rows.map((r) => ({
      ...r,
      attempt_number: Number(r.attempt_number),
      http_status: Number(r.http_status),
      created_at: new Date(r.created_at).toISOString(),
    }));
  }
}
