import Fastify, { FastifyInstance } from 'fastify';
import { getDb, resetDatabaseAndSeed } from './db';
import { config } from './config/env';
import { registerErrorHandler } from './middleware/errorHandler';
import { InvoiceService } from './services/InvoiceService';
import { PdfInvoiceGenerator } from './services/PdfInvoiceGenerator';
import { ReportingService } from './services/ReportingService';
import { registerTaxpayerRoutes } from './api/taxpayers.routes';
import { registerInvoiceRoutes } from './api/invoices.routes';

export interface AppContext {
  app: FastifyInstance;
  invoiceService: InvoiceService;
  pdfGenerator: PdfInvoiceGenerator;
  reportingService: ReportingService;
}

export async function buildApp(): Promise<AppContext> {
  const app = Fastify({ logger: false });
  const db = await getDb();

  const invoiceService = new InvoiceService(db);
  const pdfGenerator = new PdfInvoiceGenerator(db);
  const reportingService = new ReportingService(db, invoiceService);

  app.setErrorHandler(registerErrorHandler);

  app.get('/health', async () => ({
    status: 'ok',
    service: 'zatca-tax-service',
    timestamp: new Date().toISOString(),
  }));

  registerTaxpayerRoutes(app, invoiceService);
  registerInvoiceRoutes(app, invoiceService, pdfGenerator, reportingService);

  return {
    app,
    invoiceService,
    pdfGenerator,
    reportingService,
  };
}

if (require.main === module) {
  (async () => {
    await resetDatabaseAndSeed();
    const { app } = await buildApp();
    await app.listen({ port: config.port, host: '0.0.0.0' });
    console.log(`zatca-tax-service listening on port ${config.port}`);
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
