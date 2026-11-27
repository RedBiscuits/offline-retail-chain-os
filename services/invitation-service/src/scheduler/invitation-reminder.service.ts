import type { ReminderConfig } from '../config/index.js';
import type { IPushProvider } from '../providers/push/push-provider.interface.js';
import type { AuditService } from '../services/AuditService.js';
import type { TemplateService } from '../services/TemplateService.js';
import type { IInvitationStore } from '../storage/invitation-store.js';
import {
  InvitationStatus,
  type Invitation,
  type InvitationId,
} from '../types/invitation.types.js';
import { consoleLogger, type Logger } from '../utils/logger.js';
import type {
  JobOutcome,
  NotificationScheduler,
} from './notification-scheduler.js';
import { ScheduledJobType, type ScheduledJob } from './scheduled-job.types.js';

/** What InvitationService needs: schedule on creation, cancel on accept/revoke. */
export interface IInvitationReminderScheduler {
  /** Never throws: a scheduling failure must not fail the invitation request. */
  scheduleReminder(invitation: Invitation): Promise<void>;
  /** Never throws: the reminder re-checks the status before sending anyway. */
  cancelReminder(invitationId: InvitationId): Promise<void>;
}

/** Statuses meaning "delivered but not acted on yet". */
const AWAITING_RESPONSE = new Set<InvitationStatus>([
  InvitationStatus.SENT,
  InvitationStatus.DELIVERED,
]);

export function reminderJobId(invitationId: InvitationId): string {
  return `invitation-reminder:${invitationId}`;
}

/**
 * Sends an FCM push to recipients who have not accepted their invitation
 * `delayHours` after it was created. The job is cancelled (deleted) on
 * acceptance or revocation; when it runs it re-checks the invitation and only
 * sends if it is still awaiting a response and unexpired.
 */
export class InvitationReminderService implements IInvitationReminderScheduler {
  private readonly scheduler: NotificationScheduler;
  private readonly store: IInvitationStore;
  private readonly pushProvider: IPushProvider;
  private readonly templateService: TemplateService;
  private readonly auditService: AuditService;
  private readonly config: ReminderConfig;
  private readonly logger: Logger;
  private readonly now: () => number;

  constructor(
    scheduler: NotificationScheduler,
    store: IInvitationStore,
    pushProvider: IPushProvider,
    templateService: TemplateService,
    auditService: AuditService,
    config: ReminderConfig,
    logger: Logger = consoleLogger,
    now: () => number = Date.now,
  ) {
    this.scheduler = scheduler;
    this.store = store;
    this.pushProvider = pushProvider;
    this.templateService = templateService;
    this.auditService = auditService;
    this.config = config;
    this.logger = logger;
    this.now = now;
    scheduler.registerHandler(ScheduledJobType.INVITATION_REMINDER, (job) =>
      this.handle(job),
    );
  }

  public async scheduleReminder(invitation: Invitation): Promise<void> {
    // No device token: there is no way to reach the recipient by push.
    if (!invitation.recipient.fcmToken) return;
    if (!AWAITING_RESPONSE.has(invitation.status)) return;

    const runAt =
      invitation.createdAt + this.config.delayHours * 60 * 60 * 1000;
    if (runAt >= invitation.expiresAt) return; // it would expire first

    try {
      await this.scheduler.schedule({
        id: reminderJobId(invitation.id),
        type: ScheduledJobType.INVITATION_REMINDER,
        invitationId: invitation.id,
        runAt,
      });
    } catch (err) {
      this.logger.error('Failed to schedule invitation reminder', {
        invitationId: invitation.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async cancelReminder(invitationId: InvitationId): Promise<void> {
    try {
      await this.scheduler.cancel(reminderJobId(invitationId));
    } catch (err) {
      this.logger.error('Failed to cancel invitation reminder', {
        invitationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Scheduler handler: send the reminder or neglect it based on current state. */
  public async handle(job: ScheduledJob): Promise<JobOutcome> {
    const invitation = await this.store.findById(job.invitationId);
    const skipReason = this.skipReason(invitation);
    if (!invitation || skipReason) {
      this.logger.info('Invitation reminder not needed', {
        invitationId: job.invitationId,
        reason: skipReason,
      });
      return { status: 'done' };
    }

    const content = this.templateService.renderPush(invitation);
    const result = await this.pushProvider.sendPush({
      token: invitation.recipient.fcmToken ?? '',
      ...content,
    });

    await this.auditService.recordDeliveryAttempt(
      invitation.id,
      'FCM',
      result.provider,
      result.messageId,
      result.success ? 'SUCCESS' : 'FAILED',
      result.error,
    );

    if (!result.success && result.retryable) {
      return {
        status: 'retry',
        reason: result.error ?? 'Retryable push failure',
      };
    }
    return { status: 'done' };
  }

  private skipReason(invitation: Invitation | null): string | null {
    if (!invitation) return 'invitation no longer exists';
    if (!AWAITING_RESPONSE.has(invitation.status))
      return `status is ${invitation.status}`;
    if (this.now() >= invitation.expiresAt) return 'invitation has expired';
    if (!invitation.recipient.fcmToken) return 'recipient has no FCM token';
    return null;
  }
}
