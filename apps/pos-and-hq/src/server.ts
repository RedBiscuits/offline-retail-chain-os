import Fastify, { type FastifyInstance } from 'fastify';
import { PosBranchSyncCluster } from '../../../services/pos-sync-core/src';
import { buildApp as buildWalletApp } from '../../../services/wallet-ledger/src/server';
import { buildApp as buildZatcaApp, type AppContext as ZatcaContext } from '../../../services/zatca-tax/src/server';
import { buildHyperPayServer } from '../../../services/hyperpay-gateway/src/server';

export interface PosAndHqContext {
  app: FastifyInstance;
  posCluster: PosBranchSyncCluster;
  walletApp: FastifyInstance;
  zatcaContext: ZatcaContext;
  hyperpayApp: FastifyInstance;
  close: () => Promise<void>;
}

export async function buildPosAndHqApp(): Promise<PosAndHqContext> {
  const posCluster = new PosBranchSyncCluster(8);
  posCluster.seedInventory('SKU-PARACETAMOL-500', 100);

  const walletApp = buildWalletApp();
  const zatcaContext = await buildZatcaApp();
  const hyperpayApp = buildHyperPayServer();
  const app = Fastify({ logger: false });

  app.get('/health', async () => ({
    status: 'ok',
    service: 'pos-and-hq-console',
    branches: posCluster.listBranches().length,
  }));

  app.get('/api/branches', async () => ({
    branches: posCluster.listBranches(),
    availableStockParacetamol: posCluster.getGlobalAvailableStock('SKU-PARACETAMOL-500'),
  }));

  app.post<{ Params: { branchId: string } }>('/api/branches/:branchId/partition', async (req) => {
    return posCluster.setBranchLinkMode(req.params.branchId, 'PARTITIONED');
  });

  app.post<{ Params: { branchId: string } }>('/api/branches/:branchId/reconnect', async (req) => {
    posCluster.setBranchLinkMode(req.params.branchId, 'ONLINE');
    return posCluster.syncBranchToHq(req.params.branchId);
  });

  app.get('/', async (_req, reply) => {
    const branches = posCluster.listBranches();
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Offline-First Retail POS & Head-Office Control Room</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f1f5f9; margin: 2rem; }
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 1rem; margin-top: 1rem; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 1rem; }
    .online { color: #22c55e; font-weight: 700; }
    .part { color: #f59e0b; font-weight: 700; }
  </style>
</head>
<body>
  <h1>Multi-Branch Offline POS Register & Head-Office Control Room</h1>
  <p>8 Simulated Store Registers · PN-Counter Inventory · ZATCA Phase 2 Hash Chains</p>
  <div class="grid">
    ${branches
      .map(
        (b) => `<div class="card">
      <h3>${b.branchId} (${b.city})</h3>
      <p>Link: <span class="${b.linkMode === 'ONLINE' ? 'online' : 'part'}">${b.linkMode}</span></p>
      <p>Last ICV: ${b.lastIcv} | Queued: ${b.queuedReceipts} | Synced: ${b.syncedReceipts}</p>
    </div>`
      )
      .join('')}
  </div>
</body>
</html>`;
    return reply.type('text/html').send(html);
  });

  return {
    app,
    posCluster,
    walletApp,
    zatcaContext,
    hyperpayApp,
    close: async () => {
      await app.close();
      await walletApp.close();
      await zatcaContext.app.close();
      await hyperpayApp.close();
    },
  };
}
