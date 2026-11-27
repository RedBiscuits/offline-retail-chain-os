import { describe, it, expect } from 'vitest';
import { POS_GENESIS_PIH, PosBranchSyncCluster } from '../src';

describe('pos-sync-core — 8-Branch Offline POS Register & PN-Counter Sync', () => {
  it('queues sales with unbroken ZATCA ICV/PIH chains while partitioned and converges inventory on reconnect', () => {
    const cluster = new PosBranchSyncCluster(8);
    cluster.seedInventory('SKU-INSULIN-PEN', 50); // 8 * 50 = 400 global stock

    cluster.setBranchLinkMode('branch-01', 'PARTITIONED');
    cluster.setBranchLinkMode('branch-02', 'PARTITIONED');

    const r1 = cluster.ringOfflineCapableSale({
      branchId: 'branch-01',
      sku: 'SKU-INSULIN-PEN',
      quantity: 2,
      unitPriceHalalas: 10000, // 20000 + 3000 VAT = 23000
      tenders: [
        { method: 'CASH', amountHalalas: 10000, referenceId: 'cash_1' },
        { method: 'CARD_DEFERRED', amountHalalas: 13000, referenceId: 'hp_def_1' },
      ],
    });
    const r2 = cluster.ringOfflineCapableSale({
      branchId: 'branch-01',
      sku: 'SKU-INSULIN-PEN',
      quantity: 1,
      unitPriceHalalas: 10000, // 11500
      tenders: [{ method: 'CASH', amountHalalas: 11500, referenceId: 'cash_2' }],
    });

    expect(r1.icv).toBe(1);
    expect(r1.previousInvoiceHash).toBe(POS_GENESIS_PIH);
    expect(r2.icv).toBe(2);
    expect(r2.previousInvoiceHash).toBe(r1.invoiceHash);

    // While partitioned, HQ still sees 400
    expect(cluster.getGlobalAvailableStock('SKU-INSULIN-PEN')).toBe(400);

    // Reconnect branch-01 and reconcile idempotently
    cluster.setBranchLinkMode('branch-01', 'ONLINE');
    const firstSync = cluster.syncAllOnlineBranches();
    expect(firstSync.totalSyncedNow).toBe(2);
    expect(cluster.getGlobalAvailableStock('SKU-INSULIN-PEN')).toBe(397);

    // Re-running sync is idempotent (0 duplicates)
    const secondSync = cluster.syncAllOnlineBranches();
    expect(secondSync.totalSyncedNow).toBe(0);
    expect(cluster.getGlobalAvailableStock('SKU-INSULIN-PEN')).toBe(397);
  });
});
