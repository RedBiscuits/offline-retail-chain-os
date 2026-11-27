import type { AppConfig } from '../config/index.js';
import type { EmailProviderFactory } from '../providers/email/email-factory.js';
import type { ISmsFacade } from '../providers/sms/sms-facade.interface.js';
import type { IWhatsAppProvider } from '../providers/whatsapp/whatsapp-provider.interface.js';
import type { IInvitationStore } from '../storage/invitation-store.js';
import type {
  CreateInvitationInput,
  Invitation,
  InvitationId,
} from '../types/invitation.types.js';
import { InvitationStatus } from '../types/invitation.types.js';
import type { NotificationChannel, NotificationResult } from '../types/notification.types.js';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors.js';
import { generateInvitationId, generateToken } from '../utils/id.js';
import type { AuditService } from './AuditService.js';
import type { IInvitationReminderScheduler } from '../scheduler/invitation-reminder.service.js';
import type { TemplateService } from './TemplateService.js';
import { effectiveStatus } from './invitation-state.js';

/** Optimistic-concurrency attempts before reporting a conflict to the caller. */
const MAX_TRANSITION_ATTEMPTS = 5;

/** Validates the current state and returns the next one, or `null` for "no change". */
type TransitionFn = (current: Invitation, now: number) => Invitation | null;

export class InvitationService {
  private readonly store: IInvitationStore;
  private readonly emailFactory: EmailProviderFactory;
  private readonly smsFacade: ISmsFacade;
  private readonly whatsappProvider: IWhatsAppProvider;
  private readonly templateService: TemplateService;
  private readonly auditService: AuditService;
  private readonly config: AppConfig;
  private readonly reminders: IInvitationReminderScheduler;

  constructor(
    store: IInvitationStore,
    emailFactory: EmailProviderFactory,
    smsFacade: ISmsFacade,
    whatsappProvider: IWhatsAppProvider,
    templateService: TemplateService,
    auditService: AuditService,
    config: AppConfig,
    reminders: IInvitationReminderScheduler,
  ) {
    this.store = store;
    this.emailFactory = emailFactory;
    this.smsFacade = smsFacade;
    this.whatsappProvider = whatsappProvider;
    this.templateService = templateService;
    this.auditService = auditService;
    this.config = config;
    this.reminders = reminders;
  }

  public async createAndSend(input: CreateInvitationInput): Promise<Invitation> {
    const { recipient, metadata, channels, expiryHours } = input;

    if (!recipient.email && !recipient.phoneNumber) {
      throw new ValidationError('Either email or phoneNumber must be provided for invitation recipient');
    }

    if (!metadata.inviterId || !metadata.organizationId || !metadata.role) {
      throw new ValidationError('Invitation metadata requires inviterId, organizationId, and role');
    }

    const targetChannels: NotificationChannel[] = channels && channels.length > 0
      ? [...channels]
      : [];

    if (targetChannels.length === 0) {
      if (recipient.email) targetChannels.push('EMAIL');
      if (recipient.phoneNumber) targetChannels.push('SMS');
    }

    const now = Date.now();
    const ttlHours = expiryHours ?? this.config.policy.defaultExpiryHours;
    const expiresAt = now + ttlHours * 60 * 60 * 1000;

    const created = await this.store.insert({
      id: generateInvitationId(),
      recipient,
      metadata,
      channels: targetChannels,
      token: generateToken(),
      status: InvitationStatus.PENDING,
      resendCount: 0,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });

    const dispatchResults = await this.dispatchNotifications(created);
    const anySuccess = dispatchResults.some((res) => res.success);

    // The recipient may already have accepted (or an admin revoked) while the
    // remaining channels were dispatching: only a still-PENDING invitation moves on.
    const invitation = await this.transition(created.id, (current, at) =>
      current.status === InvitationStatus.PENDING
        ? {
            ...current,
            status: anySuccess ? InvitationStatus.SENT : InvitationStatus.FAILED,
            updatedAt: at,
          }
        : null,
    );

    await this.reminders.scheduleReminder(invitation);

    return invitation;
  }

  public async getById(id: InvitationId): Promise<Invitation> {
    return this.persistExpiry(await this.findByIdOrThrow(id));
  }

  public async getByToken(token: string): Promise<Invitation> {
    const invitation = await this.store.findByToken(token);
    if (!invitation) {
      throw new NotFoundError('Invitation');
    }
    return this.persistExpiry(invitation);
  }

  public async accept(token: string): Promise<Invitation> {
    const { id } = await this.getByToken(token);

    const accepted = await this.transition(id, (current, now) => {
      const status = effectiveStatus(current, now);
      if (status === InvitationStatus.ACCEPTED) {
        throw new ConflictError('Invitation has already been accepted');
      }
      if (status === InvitationStatus.REVOKED) {
        throw new ConflictError('Invitation has been revoked and cannot be accepted');
      }
      if (status === InvitationStatus.EXPIRED) {
        throw new ConflictError('Invitation has expired');
      }
      return { ...current, status: InvitationStatus.ACCEPTED, acceptedAt: now, updatedAt: now };
    });

    await this.reminders.cancelReminder(id);
    return accepted;
  }

  public async resend(id: InvitationId): Promise<Invitation> {
    const { maxResendAttempts } = this.config.policy;

    // 1. Atomically reserve a resend slot, so concurrent resends cannot exceed the limit.
    const reserved = await this.transition(id, (current, now) => {
      const status = effectiveStatus(current, now);
      if (status === InvitationStatus.ACCEPTED) {
        throw new ConflictError('Cannot resend an already accepted invitation');
      }
      if (status === InvitationStatus.REVOKED) {
        throw new ConflictError('Cannot resend a revoked invitation');
      }
      if (status === InvitationStatus.EXPIRED) {
        throw new ConflictError('Cannot resend an expired invitation');
      }
      if (current.resendCount >= maxResendAttempts) {
        throw new ConflictError(
          `Exceeded maximum resend attempts (${maxResendAttempts}) for this invitation`,
        );
      }
      return { ...current, resendCount: current.resendCount + 1, updatedAt: now };
    });

    // 2. Dispatch outside the guarded section (this can take a while).
    const dispatchResults = await this.dispatchNotifications(reserved);
    if (!dispatchResults.some((res) => res.success)) {
      return this.findByIdOrThrow(id);
    }

    // 3. Mark as sent only if nothing more important happened meanwhile
    //    (an acceptance or revocation during dispatch must not be overwritten).
    return this.transition(id, (current, now) =>
      current.status === InvitationStatus.PENDING || current.status === InvitationStatus.FAILED
        ? { ...current, status: InvitationStatus.SENT, updatedAt: now }
        : null,
    );
  }

  public async revoke(id: InvitationId, revokedBy?: string): Promise<Invitation> {
    const revoked = await this.transition(id, (current, now) => {
      const status = effectiveStatus(current, now);
      if (status === InvitationStatus.ACCEPTED) {
        throw new ConflictError('Cannot revoke an already accepted invitation');
      }
      if (status === InvitationStatus.REVOKED) {
        return null; // idempotent: keep the original revokedBy/revokedAt
      }
      return {
        ...current,
        status: InvitationStatus.REVOKED,
        revokedAt: now,
        revokedBy,
        updatedAt: now,
      };
    });

    await this.reminders.cancelReminder(id);
    return revoked;
  }

  public async list(filter?: { organizationId?: string; status?: InvitationStatus }): Promise<readonly Invitation[]> {
    return this.store.list(filter);
  }

  private async dispatchNotifications(invitation: Invitation): Promise<readonly NotificationResult[]> {
    const results: NotificationResult[] = [];

    for (const channel of invitation.channels) {
      if (channel === 'EMAIL' && invitation.recipient.email) {
        const emailContent = this.templateService.renderEmail(invitation);
        const emailStrategy = this.emailFactory.getStrategy();

        const result = await emailStrategy.send({
          to: invitation.recipient.email,
          subject: emailContent.subject,
          htmlBody: emailContent.htmlBody,
          textBody: emailContent.textBody,
          from: this.config.email.fromEmail,
        });

        await this.auditService.recordDeliveryAttempt(
          invitation.id,
          'EMAIL',
          result.provider,
          result.messageId,
          result.success ? 'SUCCESS' : 'FAILED',
          result.error,
        );

        results.push(result);
      } else if (channel === 'SMS' && invitation.recipient.phoneNumber) {
        const smsContent = this.templateService.renderSms(invitation);

        const result = await this.smsFacade.sendSms({
          to: invitation.recipient.phoneNumber,
          body: smsContent.body,
          from: this.config.twilio.fromPhoneNumber,
        });

        await this.auditService.recordDeliveryAttempt(
          invitation.id,
          'SMS',
          result.provider,
          result.messageId,
          result.success ? 'SUCCESS' : 'FAILED',
          result.error,
        );

        results.push(result);
      } else if (channel === 'WHATSAPP' && invitation.recipient.phoneNumber) {
        const whatsappContent = this.templateService.renderWhatsApp(invitation);

        const result = await this.whatsappProvider.sendTemplate({
          to: invitation.recipient.phoneNumber,
          templateName: this.config.whatsapp.templateName,
          languageCode: this.config.whatsapp.templateLanguage,
          bodyParameters: whatsappContent.bodyParameters,
          buttons: whatsappContent.buttons,
        });

        await this.auditService.recordDeliveryAttempt(
          invitation.id,
          'WHATSAPP',
          result.provider,
          result.messageId,
          result.success ? 'SUCCESS' : 'FAILED',
          result.error,
        );

        results.push(result);
      }
    }

    return results;
  }

  private async findByIdOrThrow(id: InvitationId): Promise<Invitation> {
    const invitation = await this.store.findById(id);
    if (!invitation) {
      throw new NotFoundError(`Invitation with ID "${id}"`);
    }
    return invitation;
  }

  /**
   * Atomic check-and-set: loads the latest state, lets `apply` validate it
   * (throwing to reject) and compute the next state, then writes it only if
   * nobody else wrote in between. On a lost race the whole check re-runs
   * against the new state, so guards are always evaluated on fresh data.
   */
  private async transition(id: InvitationId, apply: TransitionFn): Promise<Invitation> {
    for (let attempt = 1; attempt <= MAX_TRANSITION_ATTEMPTS; attempt++) {
      const current = await this.findByIdOrThrow(id);
      const next = apply(current, Date.now());
      if (next === null) {
        return current;
      }
      const saved = await this.store.compareAndSet(current.version, next);
      if (saved) {
        return saved;
      }
    }
    throw new ConflictError('Invitation was modified concurrently; please retry');
  }

  /** Persists a time-based expiry the first time an expired invitation is read. */
  private async persistExpiry(invitation: Invitation): Promise<Invitation> {
    if (effectiveStatus(invitation, Date.now()) !== InvitationStatus.EXPIRED ||
        invitation.status === InvitationStatus.EXPIRED) {
      return invitation;
    }
    return this.transition(invitation.id, (current, now) =>
      effectiveStatus(current, now) === InvitationStatus.EXPIRED &&
      current.status !== InvitationStatus.EXPIRED
        ? { ...current, status: InvitationStatus.EXPIRED, updatedAt: now }
        : null,
    );
  }
}
