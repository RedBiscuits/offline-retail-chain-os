export type BranchLinkMode = 'ONLINE' | 'PARTITIONED';

export interface SplitTenderLeg {
  readonly method: 'CASH' | 'CARD_DEFERRED' | 'WALLET';
  readonly amountHalalas: number;
  readonly referenceId: string;
}

export interface OfflineReceiptRecord {
  readonly receiptId: string;
  readonly branchId: string;
  readonly icv: number;
  readonly previousInvoiceHash: string;
  readonly invoiceHash: string;
  readonly sku: string;
  readonly quantity: number;
  readonly subtotalHalalas: number;
  readonly vatHalalas: number;
  readonly totalHalalas: number;
  readonly tenders: readonly SplitTenderLeg[];
  readonly createdAt: string;
  syncedToHq: boolean;
}

export interface BranchNodeStatus {
  readonly branchId: string;
  readonly city: string;
  linkMode: BranchLinkMode;
  lastIcv: number;
  lastInvoiceHash: string;
  queuedReceipts: number;
  syncedReceipts: number;
}

export interface InventoryPnCounter {
  readonly sku: string;
  readonly restockedByBranch: Record<string, number>;
  readonly soldByBranch: Record<string, number>;
}
