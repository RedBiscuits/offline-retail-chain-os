import Fastify, { type FastifyInstance } from 'fastify';
import { type AppConfig, loadConfig } from './config/index.js';
import { registerErrorHandler } from './plugins/error-handler.js';
import { EmailProviderFactory } from './providers/email/email-factory.js';
import { TwilioSmsFacade } from './providers/sms/twilio.facade.js';
import { WhatsAppCloudFacade } from './providers/whatsapp/whatsapp-cloud.facade.js';
import type { IWhatsAppProvider } from './providers/whatsapp/whatsapp-provider.interface.js';
import { InMemoryInvitationStore, type IInvitationStore } from './storage/invitation-store.js';
import { AuditService } from './services/AuditService.js';
import { TemplateService } from './services/TemplateService.js';
import { InvitationService } from './services/InvitationService.js';
import { invitationRoutes } from './routes/invitation.routes.js';
import { bulkInvitationRoutes } from './routes/bulk-invitation.routes.js';
import type { IMessageBroker } from './messaging/message-broker.interface.js';
import {
  InMemoryBulkInvitationJobStore,
  type IBulkInvitationJobStore,
} from './storage/bulk-invitation-job-store.js';
import { BulkInvitationService } from './services/BulkInvitationService.js';
import { BulkInvitationConsumer } from './consumers/bulk-invitation.consumer.js';
import { consoleLogger, type Logger } from './utils/logger.js';
import { drainingPlugin } from './plugins/draining.js';
import {
  createShutdownSteps,
  runShutdownSteps,
  type ShutdownReport,
} from './lifecycle/graceful-shutdown.js';
import { authPlugin } from './auth/auth.plugin.js';
import { createJwtVerifier } from './auth/jwt-verifier.js';
import { FcmPushFacade } from './providers/push/fcm.facade.js';
import type { IPushProvider } from './providers/push/push-provider.interface.js';
import { NotificationScheduler } from './scheduler/notification-scheduler.js';
import { InvitationReminderService } from './scheduler/invitation-reminder.service.js';
import {
  InMemoryScheduledJobStore,
  type IScheduledJobStore,
} from './storage/scheduled-job-store.js';

export interface AppDependencies {
  readonly config?: AppConfig;
  readonly store?: IInvitationStore;
  readonly emailFactory?: EmailProviderFactory;
  readonly smsFacade?: TwilioSmsFacade;
  readonly whatsappProvider?: IWhatsAppProvider;
  readonly templateService?: TemplateService;
  readonly auditService?: AuditService;
  readonly invitationService?: InvitationService;
  /** Enables bulk invitations (publisher + in-process consumer) when provided. */
  readonly messageBroker?: IMessageBroker;
  readonly bulkJobStore?: IBulkInvitationJobStore;
  readonly logger?: Logger;
  readonly pushProvider?: IPushProvider;
  readonly scheduledJobStore?: IScheduledJobStore;
  readonly notificationScheduler?: NotificationScheduler;
}

declare module 'fastify' {
  interface FastifyInstance {
    /**
     * Graceful shutdown, in order: stop accepting requests, drain in-flight
     * bulk batches, stop the notification scheduler, close Fastify (waiting for
     * in-flight requests), close the message broker. Each step is bounded by
     * `shutdown.timeoutMs`. Idempotent: later calls return the same report.
     */
    gracefulShutdown(signal?: string): Promise<ShutdownReport>;
  }
}

export function buildApp(deps: AppDependencies = {}): FastifyInstance {
  const app = Fastify({
    logger: false,
  });

  const appConfig = deps.config ?? loadConfig();
  const store = deps.store ?? new InMemoryInvitationStore();
  const emailFactory = deps.emailFactory ?? new EmailProviderFactory(appConfig.email);
  const smsFacade = deps.smsFacade ?? new TwilioSmsFacade(appConfig.twilio);
  const whatsappProvider = deps.whatsappProvider ?? new WhatsAppCloudFacade(appConfig.whatsapp);
  const templateService = deps.templateService ?? new TemplateService(appConfig.policy.appBaseUrl);
  const auditService = deps.auditService ?? new AuditService(store);
  const logger = deps.logger ?? consoleLogger;

  // Registered first so its hooks run before any other request handling.
  app.register(drainingPlugin);

  const notificationScheduler =
    deps.notificationScheduler ??
    new NotificationScheduler(
      deps.scheduledJobStore ?? new InMemoryScheduledJobStore(),
      appConfig.reminders,
      logger,
    );
  const reminderService = new InvitationReminderService(
    notificationScheduler,
    store,
    deps.pushProvider ?? new FcmPushFacade(appConfig.fcm),
    templateService,
    auditService,
    appConfig.reminders,
    logger,
  );
  app.addHook('onReady', async () => notificationScheduler.start());
  app.addHook('onClose', () => notificationScheduler.stop());

  const invitationService = deps.invitationService ?? new InvitationService(
    store,
    emailFactory,
    smsFacade,
    whatsappProvider,
    templateService,
    auditService,
    appConfig,
    reminderService,
  );

  // Bulk jobs and invitations live in in-process stores, so the consumer must
  // run in the same process as the API that accepted the submission.
  let bulkInvitationService: BulkInvitationService | null = null;
  let bulkConsumer: BulkInvitationConsumer | null = null;
  if (deps.messageBroker) {
    const bulkJobStore = deps.bulkJobStore ?? new InMemoryBulkInvitationJobStore();
    bulkInvitationService = new BulkInvitationService(
      bulkJobStore,
      deps.messageBroker,
      appConfig.rabbitmq.bulkInvitationsQueue,
      appConfig.bulk,
    );
    const consumer = new BulkInvitationConsumer(
      deps.messageBroker,
      invitationService,
      bulkJobStore,
      {
        queue: appConfig.rabbitmq.bulkInvitationsQueue,
        batchSize: appConfig.bulk.batchSize,
        prefetch: appConfig.rabbitmq.prefetch,
        maxItemsPerMessage: appConfig.bulk.maxInvitations,
      },
      logger,
    );
    app.addHook('onReady', () => consumer.start());
    app.addHook('onClose', () => consumer.stop());
    bulkConsumer = consumer;
  }

  let shutdownReport: Promise<ShutdownReport> | null = null;
  app.decorate('gracefulShutdown', (signal?: string): Promise<ShutdownReport> => {
    shutdownReport ??= (async (): Promise<ShutdownReport> => {
      logger.info('Graceful shutdown started', { signal });
      const report = await runShutdownSteps(
        createShutdownSteps(
          {
            http: app,
            bulkConsumer,
            scheduler: notificationScheduler,
            broker: deps.messageBroker,
          },
          appConfig.shutdown.timeoutMs,
        ),
        logger,
      );
      logger.info('Graceful shutdown finished', { ok: report.ok });
      return report;
    })();
    return shutdownReport;
  });

  registerErrorHandler(app);

  // Throws on partial/unsafe auth config; `null` (not configured) fails closed.
  app.register(authPlugin, {
    verifier: createJwtVerifier(appConfig.auth),
    logger,
  });

  app.get('/health', async () => ({
    status: 'ok',
    timestamp: Date.now(),
    service: 'invitation-service',
  }));

  app.register(bulkInvitationRoutes, {
    prefix: '/api/v1/invitations/bulk',
    bulkInvitationService,
    maxInvitations: appConfig.bulk.maxInvitations,
  });

  app.register(invitationRoutes, {
    prefix: '/api/v1/invitations',
    invitationService,
    auditService,
  });

  return app;
}
