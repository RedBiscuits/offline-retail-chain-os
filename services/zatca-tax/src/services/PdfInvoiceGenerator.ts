import PDFDocument from 'pdfkit';
import crypto from 'crypto';
import type { PGlite } from '@electric-sql/pglite';
import { InvoiceWithLines, TaxpayerRecord } from '../types/zatca';
import { TaxCalculationEngine } from './TaxCalculationEngine';

export interface GeneratedPdfArtifact {
  invoiceId: string;
  contentSha256: string;
  byteSize: number;
  buffer: Buffer;
  generatedAt: string;
}

export class PdfInvoiceGenerator {
  constructor(private readonly db: PGlite) {}

  async generateAndStorePdf(
    invoice: InvoiceWithLines,
    taxpayer: TaxpayerRecord
  ): Promise<GeneratedPdfArtifact> {
    const buffer = await this.renderInvoicePdfBuffer(invoice, taxpayer);
    const contentSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const pdfBase64 = buffer.toString('base64');

    const inserted = await this.db.query<{ generated_at: string }>(
      `INSERT INTO invoice_pdf_artifacts (invoice_id, content_sha256, byte_size, pdf_base64)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (invoice_id) DO UPDATE SET
         content_sha256 = EXCLUDED.content_sha256,
         byte_size = EXCLUDED.byte_size,
         pdf_base64 = EXCLUDED.pdf_base64,
         generated_at = NOW()
       RETURNING generated_at`,
      [invoice.id, contentSha256, buffer.byteLength, pdfBase64]
    );

    return {
      invoiceId: invoice.id,
      contentSha256,
      byteSize: buffer.byteLength,
      buffer,
      generatedAt: new Date(inserted.rows[0].generated_at).toISOString(),
    };
  }

  private renderInvoicePdfBuffer(
    invoice: InvoiceWithLines,
    taxpayer: TaxpayerRecord
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({
        size: 'A4',
        margin: 45,
        info: {
          Title: `ZATCA Tax Invoice ${invoice.invoice_number}`,
          Author: taxpayer.legal_name_en,
          Subject: `UUID:${invoice.uuid} ICV:${invoice.icv ?? 'DRAFT'}`,
        },
      });

      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', (err) => reject(err));

      const docTitle =
        invoice.invoice_type_code === '381'
          ? 'SIMPLIFIED CREDIT NOTE (381)'
          : invoice.invoice_type_code === '383'
          ? 'SIMPLIFIED DEBIT NOTE (383)'
          : 'SIMPLIFIED TAX INVOICE (B2C - 0200000)';

      doc.fontSize(16).text(docTitle, { align: 'center' });
      doc.moveDown(0.5);
      doc.fontSize(10).text(`Seller: ${taxpayer.legal_name_en}`, { align: 'left' });
      doc.text(`VAT Registration Number: ${taxpayer.vat_number}`);
      doc.text(`Commercial Registration (CRN): ${taxpayer.crn_number}`);
      doc.text(
        `Address: ${taxpayer.building_number} ${taxpayer.street_name}, ${taxpayer.city} ${taxpayer.postal_code}, ${taxpayer.country_code}`
      );

      doc.moveDown(0.8);
      doc.text(`Invoice Number: ${invoice.invoice_number}`);
      doc.text(`Invoice UUID: ${invoice.uuid}`);
      doc.text(`Status: ${invoice.status}`);
      doc.text(`ICV (Invoice Counter Value): ${invoice.icv ?? 'UNASSIGNED'}`);
      doc.text(`Issued At: ${invoice.issued_at ?? 'N/A'}`);
      doc.text(`Customer: ${invoice.customer_name}`);
      if (invoice.billing_reference_id) {
        doc.text(`Billing Reference Invoice ID: ${invoice.billing_reference_id}`);
      }

      doc.moveDown(0.8);
      doc.fontSize(11).text('Line Items (Amounts in SAR)', { underline: true });
      doc.moveDown(0.4);

      doc.fontSize(9);
      for (const line of invoice.lines) {
        const unitSar = TaxCalculationEngine.formatSar(line.unit_price_halalas);
        const netSar = TaxCalculationEngine.formatSar(line.net_amount_halalas);
        const vatSar = TaxCalculationEngine.formatSar(line.vat_amount_halalas);
        const totalSar = TaxCalculationEngine.formatSar(line.line_total_halalas);
        doc.text(
          `${line.line_number}. [${line.sku}] ${line.item_name_en} | Qty: ${line.quantity} x ${unitSar} SAR | Net: ${netSar} SAR | VAT (${line.vat_category} ${line.vat_rate_bps / 100}%): ${vatSar} SAR | Total: ${totalSar} SAR`
        );
      }

      doc.moveDown(0.8);
      doc.fontSize(10);
      doc.text(`Subtotal (Excl. VAT): ${TaxCalculationEngine.formatSar(invoice.subtotal_halalas)} SAR`);
      doc.text(`Total Discount: ${TaxCalculationEngine.formatSar(invoice.discount_halalas)} SAR`);
      doc.text(`Taxable Amount: ${TaxCalculationEngine.formatSar(invoice.taxable_amount_halalas)} SAR`);
      doc.text(`Total VAT (15%): ${TaxCalculationEngine.formatSar(invoice.vat_amount_halalas)} SAR`);
      doc.fontSize(12).text(
        `Grand Total (Incl. VAT): ${TaxCalculationEngine.formatSar(invoice.total_amount_halalas)} SAR`
      );

      doc.moveDown(1);
      doc.fontSize(8);
      doc.text(`Previous Invoice Hash (PIH): ${invoice.previous_invoice_hash ?? 'N/A'}`);
      doc.text(`Invoice Cryptographic Hash: ${invoice.invoice_hash ?? 'N/A'}`);
      doc.text(`TLV QR Code Base64: ${invoice.tlv_qr_base64 ?? 'N/A'}`);

      doc.end();
    });
  }
}
