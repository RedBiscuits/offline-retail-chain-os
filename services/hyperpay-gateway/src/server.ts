import Fastify, { type FastifyInstance } from 'fastify';
import { config } from './config/env';
import { SIGNATURE_HEADER, verify } from './security/webhookSignature';
import { gatewayBreaker } from './services/gatewayBreaker';
import { outbox } from './services/outbox';
import { vault } from './services/vault';
import type { VaultedPaymentMethod } from './types/hyperpay';

export function buildHyperPayServer(): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get('/health', async () => {
    const outboxStats = await outbox.stats();
    const circuit = gatewayBreaker.getMetrics();
    return {
      status: 'ok',
      service: 'hyperpay-gateway',
      vaultEnabled: vault.enabled,
      circuitState: circuit.state,
      outboxPending: outboxStats.pending,
    };
  });

  app.get('/api/circuit', async () => {
    return gatewayBreaker.getMetrics();
  });

  app.get('/api/outbox/stats', async () => {
    return outbox.stats();
  });

  app.post<{
    Body: {
      transactionId: string;
      customerId?: string;
      method: VaultedPaymentMethod;
    };
  }>('/api/vault/tokenize', async (request, reply) => {
    const { transactionId, customerId, method } = request.body;
    const stored = await vault.store(method, {
      transactionId,
      customerEmail: customerId,
    });
    if (!stored) {
      return reply.code(503).send({ error: 'VAULT_DISABLED' });
    }
    return reply.code(stored.created ? 201 : 200).send(stored);
  });

  app.post('/api/webhook/hyperpay', async (request, reply) => {
    const sigHeader = request.headers[SIGNATURE_HEADER] as string | undefined;
    const rawBody = JSON.stringify(request.body ?? {});
    const check = verify(sigHeader, rawBody, {
      secret: config.webhook.secret ?? 'default-webhook-key',
      toleranceSec: config.webhook.signatureToleranceSec,
    });
    if (!check.ok) {
      return reply.code(401).send({ error: 'INVALID_WEBHOOK_SIGNATURE', reason: check.reason });
    }
    return reply.code(202).send({ status: 'ACCEPTED' });
  });

  return app;
}
