import { buildApp } from './app.js';
import { config } from './config/index.js';
import { AmqpMessageBroker } from './messaging/amqp-message-broker.js';
import { registerShutdownSignals } from './lifecycle/graceful-shutdown.js';
import { consoleLogger } from './utils/logger.js';

async function bootstrap(): Promise<void> {
  let broker: AmqpMessageBroker | undefined;

  try {
    if (config.rabbitmq.url) {
      // Fails fast if RabbitMQ is unreachable after the initial retries.
      broker = await AmqpMessageBroker.connect({
        url: config.rabbitmq.url,
        queues: [config.rabbitmq.bulkInvitationsQueue],
        initialConnectRetries: config.rabbitmq.initialConnectRetries,
      });
    } else {
      console.warn('⚠️  RABBITMQ_URL is not set: bulk invitations are disabled');
    }

    if (!config.auth.jwtSecret && !config.auth.jwksUrl) {
      console.warn(
        '⚠️  Auth is not configured (set AUTH_JWT_SECRET or AUTH_JWKS_URL): protected admin routes will respond 503',
      );
    }

    const app = buildApp({ config, messageBroker: broker });

    registerShutdownSignals(process, {
      shutdown: (signal) => app.gracefulShutdown(signal),
      exit: (code) => process.exit(code),
      logger: consoleLogger,
    });

    const address = await app.listen({
      port: config.server.port,
      host: config.server.host,
    });
    console.log(`🚀 Invitation & Notification Service running at ${address}`);
  } catch (err) {
    console.error('Failed to start server:', err);
    await broker?.close().catch(() => {});
    process.exit(1);
  }
}

bootstrap();
