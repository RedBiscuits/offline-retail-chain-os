import {
  CalculatedLineItem,
  InvoiceLineInput,
  VatCategory,
  VatExemptionCode,
} from '../types/zatca';

const VAT_RATES_BPS: Record<VatCategory, number> = {
  S: 1500, // 15.00% KSA Standard Rate
  Z: 0,    // 0.00% Zero-rated export / qualifying medical & educational
  E: 0,    // 0.00% Exempt financial / residential real estate
  O: 0,    // 0.00% Out of VAT scope
};

const VALID_EXEMPTION_CODES_BY_CATEGORY: Record<Exclude<VatCategory, 'S'>, VatExemptionCode[]> = {
  Z: ['VATEX-SA-32', 'VATEX-SA-33', 'VATEX-SA-34-1', 'VATEX-SA-EDU', 'VATEX-SA-HEA'],
  E: ['VATEX-SA-29', 'VATEX-SA-29-7', 'VATEX-SA-30'],
  O: ['VATEX-SA-OOS'],
};

const DEFAULT_EXEMPTION_REASONS: Record<VatExemptionCode, string> = {
  'VATEX-SA-29': 'Financial services mentioned in Article 29 of the VAT Regulations',
  'VATEX-SA-29-7': 'Life insurance services mentioned in Article 29 of the VAT Regulations',
  'VATEX-SA-30': 'Real estate transactions mentioned in Article 30 of the VAT Regulations',
  'VATEX-SA-32': 'Export of goods from the Kingdom of Saudi Arabia',
  'VATEX-SA-33': 'Export of services from the Kingdom of Saudi Arabia',
  'VATEX-SA-34-1': 'International transport of goods and passengers',
  'VATEX-SA-EDU': 'Private education to Saudi citizens',
  'VATEX-SA-HEA': 'Private healthcare to Saudi citizens',
  'VATEX-SA-OOS': 'Supply outside the scope of KSA Value Added Tax',
};

export interface VatCategorySubtotal {
  vatCategory: VatCategory;
  vatRateBps: number;
  taxableAmountHalalas: number;
  vatAmountHalalas: number;
  exemptionCode: VatExemptionCode | null;
  exemptionReason: string | null;
}

export interface InvoiceCalculationSummary {
  lines: CalculatedLineItem[];
  categorySubtotals: VatCategorySubtotal[];
  subtotalHalalas: number;
  discountHalalas: number;
  documentAllowanceHalalas: number;
  taxableAmountHalalas: number;
  vatAmountHalalas: number;
  totalAmountHalalas: number;
}

export class TaxCalculationEngine {
  static getVatRateBps(category: VatCategory): number {
    return VAT_RATES_BPS[category] ?? 1500;
  }

  static formatSar(halalas: number): string {
    return (halalas / 100).toFixed(2);
  }

  static resolveExemptionMetadata(
    category: VatCategory,
    code?: VatExemptionCode,
    reason?: string
  ): { code: VatExemptionCode | null; reason: string | null } {
    if (category === 'S') {
      if (code) {
        throw new Error('INVALID_EXEMPTION_ON_STANDARD_RATE');
      }
      return { code: null, reason: null };
    }

    const allowedCodes = VALID_EXEMPTION_CODES_BY_CATEGORY[category];
    const resolvedCode = code ?? allowedCodes[0];

    if (!allowedCodes.includes(resolvedCode)) {
      throw new Error(`INVALID_VAT_EXEMPTION_CODE:${resolvedCode}_FOR_${category}`);
    }

    const resolvedReason = reason?.trim() || DEFAULT_EXEMPTION_REASONS[resolvedCode];
    return { code: resolvedCode, reason: resolvedReason };
  }

  static calculateInvoiceTotals(
    items: InvoiceLineInput[],
    documentAllowanceHalalas = 0
  ): InvoiceCalculationSummary {
    if (!items || items.length === 0) {
      throw new Error('EMPTY_LINE_ITEMS');
    }
    if (documentAllowanceHalalas < 0 || !Number.isInteger(documentAllowanceHalalas)) {
      throw new Error('INVALID_DOCUMENT_ALLOWANCE');
    }

    let subtotalHalalas = 0;
    let discountHalalas = 0;
    let lineNetSumHalalas = 0;
    let lineVatSumHalalas = 0;

    const subtotalsMap = new Map<VatCategory, VatCategorySubtotal>();

    const lines: CalculatedLineItem[] = items.map((item, idx) => {
      if (item.quantity <= 0 || !Number.isInteger(item.quantity)) {
        throw new Error(`INVALID_LINE_QUANTITY at line ${idx + 1}`);
      }
      if (item.unitPriceHalalas < 0 || !Number.isInteger(item.unitPriceHalalas)) {
        throw new Error(`INVALID_UNIT_PRICE at line ${idx + 1}`);
      }

      const grossLine = item.quantity * item.unitPriceHalalas;
      const lineDiscount = item.discountHalalas ?? 0;
      if (lineDiscount < 0 || lineDiscount > grossLine) {
        throw new Error(`INVALID_LINE_DISCOUNT at line ${idx + 1}`);
      }

      const netAmount = grossLine - lineDiscount;
      const vatCategory: VatCategory = item.vatCategory ?? 'S';
      const vatRateBps = this.getVatRateBps(vatCategory);
      const exemption = this.resolveExemptionMetadata(
        vatCategory,
        item.vatExemptionCode,
        item.vatExemptionReason
      );

      const vatAmount = Math.round((netAmount * vatRateBps) / 10000);
      const lineTotal = netAmount + vatAmount;

      subtotalHalalas += grossLine;
      discountHalalas += lineDiscount;
      lineNetSumHalalas += netAmount;
      lineVatSumHalalas += vatAmount;

      const existingSub = subtotalsMap.get(vatCategory);
      if (existingSub) {
        existingSub.taxableAmountHalalas += netAmount;
        existingSub.vatAmountHalalas += vatAmount;
      } else {
        subtotalsMap.set(vatCategory, {
          vatCategory,
          vatRateBps,
          taxableAmountHalalas: netAmount,
          vatAmountHalalas: vatAmount,
          exemptionCode: exemption.code,
          exemptionReason: exemption.reason,
        });
      }

      return {
        lineNumber: idx + 1,
        itemNameAr: item.itemNameAr,
        itemNameEn: item.itemNameEn,
        sku: item.sku,
        quantity: item.quantity,
        unitPriceHalalas: item.unitPriceHalalas,
        discountHalalas: lineDiscount,
        netAmountHalalas: netAmount,
        vatCategory,
        vatRateBps,
        vatExemptionCode: exemption.code,
        vatExemptionReason: exemption.reason,
        vatAmountHalalas: vatAmount,
        lineTotalHalalas: lineTotal,
      };
    });

    if (documentAllowanceHalalas > lineNetSumHalalas) {
      throw new Error('INVALID_DOCUMENT_ALLOWANCE_EXCEEDS_NET');
    }

    const taxableAmountHalalas = lineNetSumHalalas - documentAllowanceHalalas;
    const allowanceVatReduction =
      documentAllowanceHalalas > 0 && subtotalsMap.has('S')
        ? Math.round((documentAllowanceHalalas * 1500) / 10000)
        : 0;
    const vatAmountHalalas = Math.max(0, lineVatSumHalalas - allowanceVatReduction);
    const totalAmountHalalas = taxableAmountHalalas + vatAmountHalalas;

    return {
      lines,
      categorySubtotals: Array.from(subtotalsMap.values()),
      subtotalHalalas,
      discountHalalas,
      documentAllowanceHalalas,
      taxableAmountHalalas,
      vatAmountHalalas,
      totalAmountHalalas,
    };
  }
}
