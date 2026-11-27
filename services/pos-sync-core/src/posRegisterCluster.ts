import crypto from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import type {
  BranchLinkMode,
  BranchNodeStatus,
  InventoryPnCounter,
  OfflineReceiptRecord,
  SplitTenderLeg,
} from './types';

export const POS_GENESIS_PIH = Buffer.from('0'.repeat(64), 'hex').toString('base64');

function computeReceiptHash(payload: string): string {
  return crypto.createHash('sha256').update(payload, 'utf8').digest('base64');
}

interface InternalBranchState {
  status: BranchNodeStatus;
  outbox: OfflineReceiptRecord[];
  localRestocked: Record<string, number>;
  localSold: Record<string, number>;
}

/**
 * Coordinates 8 offline-capable retail branch registers with local ZATCA ICV/PIH hash chains,
 * PN-Counter CRDT inventory state, and a fault-injecting branch-to-HQ sync proxy.
 */
export class PosBranchSyncCluster {
  private readonly branches = new Map<string, InternalBranchState>();
  private readonly hqSyncedReceipts = new Map<string, OfflineReceiptRecord>();
  private readonly hqInventory = new Map<string, InventoryPnCounter>();

  constructor(branchCount = 8) {
    const cities = [
      'Riyadh-Olaya',
      'Riyadh-Malqa',
      'Jeddah-Tahlia',
      'Jeddah-Corniche',
      'Dammam-Bay',
      'Khobar-North',
      'Makkah-Central',
      'Madinah-Ring',
    ];
    for (let i = 0; i < branchCount; i++) {
      const branchId = `branch-${String(i + 1).padStart(2, '0')}`;
      this.branches.set(branchId, {
        status: {
          branchId,
          city: cities[i % cities.length],
          linkMode: 'ONLINE',
          lastIcv: 0,
          lastInvoiceHash: POS_GENESIS_PIH,
          queuedReceipts: 0,
          syncedReceipts: 0,
        },
        outbox: [],
        localRestocked: {},
        localSold: {},
      });
    }
  }

  seedInventory(sku: string, initialUnitsPerBranch: number): void {
    const restockedByBranch: Record<string, number> = {};
    for (const [branchId, branch] of this.branches.entries()) {
      branch.localRestocked[sku] = (branch.localRestocked[sku] ?? 0) + initialUnitsPerBranch;
      restockedByBranch[branchId] = branch.localRestocked[sku];
    }
    this.hqInventory.set(sku, {
      sku,
      restockedByBranch,
      soldByBranch: {},
    });
  }

  setBranchLinkMode(branchId: string, mode: BranchLinkMode): BranchNodeStatus {
    const branch = this.branches.get(branchId);
    if (!branch) throw new Error('BRANCH_NOT_FOUND');
    branch.status.linkMode = mode;
    return { ...branch.status };
  }

  listBranches(): BranchNodeStatus[] {
    return Array.from(this.branches.values()).map((b) => ({ ...b.status }));
  }

  ringOfflineCapableSale(input: {
    branchId: string;
    receiptId?: string;
    sku: string;
    quantity: number;
    unitPriceHalalas: number;
    tenders: SplitTenderLeg[];
  }): OfflineReceiptRecord {
    const branch = this.branches.get(input.branchId);
    if (!branch) throw new Error('BRANCH_NOT_FOUND');

    const subtotalHalalas = input.quantity * input.unitPriceHalalas;
    const vatHalalas = Math.round((subtotalHalalas * 15) / 100);
    const totalHalalas = subtotalHalalas + vatHalalas;
    const tenderSum = input.tenders.reduce((acc, t) => acc + t.amountHalalas, 0);
    if (tenderSum !== totalHalalas) {
      throw new Error('SPLIT_TENDER_IMBALANCE');
    }

    const nextIcv = branch.status.lastIcv + 1;
    const prevHash = branch.status.lastInvoiceHash;
    const receiptId = input.receiptId ?? `rcpt_${input.branchId}_${uuidv4().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const canonical = `${receiptId}|${input.branchId}|${nextIcv}|${prevHash}|${input.sku}|${input.quantity}|${totalHalalas}`;
    const invoiceHash = computeReceiptHash(canonical);

    const record: OfflineReceiptRecord = {
      receiptId,
      branchId: input.branchId,
      icv: nextIcv,
      previousInvoiceHash: prevHash,
      invoiceHash,
      sku: input.sku,
      quantity: input.quantity,
      subtotalHalalas,
      vatHalalas,
      totalHalalas,
      tenders: input.tenders,
      createdAt,
      syncedToHq: false,
    };

    branch.status.lastIcv = nextIcv;
    branch.status.lastInvoiceHash = invoiceHash;
    branch.localSold[input.sku] = (branch.localSold[input.sku] ?? 0) + input.quantity;
    branch.outbox.push(record);
    branch.status.queuedReceipts = branch.outbox.filter((r) => !r.syncedToHq).length;

    if (branch.status.linkMode === 'ONLINE') {
      this.syncBranchToHq(input.branchId);
    }

    return { ...record };
  }

  syncBranchToHq(branchId: string): { syncedNow: number; skippedOffline: boolean } {
    const branch = this.branches.get(branchId);
    if (!branch) throw new Error('BRANCH_NOT_FOUND');
    if (branch.status.linkMode === 'PARTITIONED') {
      return { syncedNow: 0, skippedOffline: true };
    }

    let syncedNow = 0;
    for (const receipt of branch.outbox) {
      if (!this.hqSyncedReceipts.has(receipt.receiptId)) {
        this.hqSyncedReceipts.set(receipt.receiptId, { ...receipt, syncedToHq: true });
        syncedNow += 1;
      }
      receipt.syncedToHq = true;
    }

    for (const [sku, soldQty] of Object.entries(branch.localSold)) {
      const existing = this.hqInventory.get(sku) ?? {
        sku,
        restockedByBranch: {},
        soldByBranch: {},
      };
      existing.restockedByBranch[branchId] = Math.max(
        existing.restockedByBranch[branchId] ?? 0,
        branch.localRestocked[sku] ?? 0
      );
      existing.soldByBranch[branchId] = Math.max(
        existing.soldByBranch[branchId] ?? 0,
        soldQty
      );
      this.hqInventory.set(sku, existing);
    }

    branch.status.queuedReceipts = branch.outbox.filter((r) => !r.syncedToHq).length;
    branch.status.syncedReceipts = branch.outbox.filter((r) => r.syncedToHq).length;
    return { syncedNow, skippedOffline: false };
  }

  syncAllOnlineBranches(): { totalSyncedNow: number; hqTotalReceipts: number } {
    let totalSyncedNow = 0;
    for (const branchId of this.branches.keys()) {
      const res = this.syncBranchToHq(branchId);
      totalSyncedNow += res.syncedNow;
    }
    return { totalSyncedNow, hqTotalReceipts: this.hqSyncedReceipts.size };
  }

  getGlobalAvailableStock(sku: string): number {
    const entry = this.hqInventory.get(sku);
    if (!entry) return 0;
    const totalIn = Object.values(entry.restockedByBranch).reduce((a, b) => a + b, 0);
    const totalOut = Object.values(entry.soldByBranch).reduce((a, b) => a + b, 0);
    return totalIn - totalOut;
  }
}
