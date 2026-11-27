import type { Invitation } from '../types/invitation.types.js';
import type { WhatsAppTemplateButton } from '../types/notification.types.js';

export interface RenderedEmail {
  readonly subject: string;
  readonly htmlBody: string;
  readonly textBody: string;
}

export interface RenderedSms {
  readonly body: string;
}

export interface RenderedWhatsApp {
  readonly bodyParameters: readonly string[];
  readonly buttons: readonly WhatsAppTemplateButton[];
}

export interface RenderedPush {
  readonly title: string;
  readonly body: string;
  readonly data: Readonly<Record<string, string>>;
}

/** Quick reply payload prefix emitted when a recipient taps "Decline". */
export const WHATSAPP_DECLINE_PAYLOAD_PREFIX = 'INVITATION_DECLINE:';

export class TemplateService {
  private readonly appBaseUrl: string;

  constructor(appBaseUrl = 'https://app.example.com') {
    this.appBaseUrl = appBaseUrl;
  }

  public renderEmail(invitation: Invitation): RenderedEmail {
    const inviteUrl = `${this.appBaseUrl}/invitations/accept?token=${invitation.token}`;
    const inviterName = invitation.metadata.inviterName;
    const orgId = invitation.metadata.organizationId;
    const role = invitation.metadata.role;
    const recipientName = invitation.recipient.name ?? 'there';
    const customMessage = invitation.metadata.customMessage
      ? `<p style="font-style: italic; color: #555;">"${invitation.metadata.customMessage}"</p>`
      : '';

    const subject = `${inviterName} invited you to join ${orgId}`;

    const htmlBody = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>${subject}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333;">
  <h2>Hello ${recipientName},</h2>
  <p><strong>${inviterName}</strong> has invited you to join <strong>${orgId}</strong> as <strong>${role}</strong>.</p>
  ${customMessage}
  <p style="margin: 24px 0;">
    <a href="${inviteUrl}" style="background-color: #2563eb; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">
      Accept Invitation
    </a>
  </p>
  <p style="font-size: 13px; color: #777;">This invitation expires in 72 hours.</p>
</body>
</html>`;

    const textBody = `Hello ${recipientName},\n\n${inviterName} has invited you to join ${orgId} as ${role}.\n\nAccept your invitation here: ${inviteUrl}\n\nThis invitation expires in 72 hours.`;

    return { subject, htmlBody, textBody };
  }

  public renderSms(invitation: Invitation): RenderedSms {
    const inviteUrl = `${this.appBaseUrl}/invite/${invitation.token.slice(0, 8)}`;
    const inviterName = invitation.metadata.inviterName;
    const orgId = invitation.metadata.organizationId;

    return {
      body: `${inviterName} invited you to join ${orgId}. Accept here: ${inviteUrl}`,
    };
  }

  /** Push reminder for an invitation that has not been accepted yet. */
  public renderPush(invitation: Invitation): RenderedPush {
    const orgId = invitation.metadata.organizationId;
    return {
      title: `Reminder: you're invited to join ${orgId}`,
      body: `${invitation.metadata.inviterName} invited you to join ${orgId} as ${invitation.metadata.role}. Tap to accept.`,
      data: {
        type: 'INVITATION_REMINDER',
        invitationId: invitation.id,
        acceptUrl: `${this.appBaseUrl}/invitations/accept?token=${invitation.token}`,
      },
    };
  }

  /**
   * Renders parameters for the pre-approved WhatsApp invitation template:
   *   Body:     "Hi {{1}}, {{2}} has invited you to join {{3}} as {{4}}."
   *   Button 0: URL "Accept Invitation" -> {appBaseUrl}/invitations/accept?token={{1}}
   *   Button 1: Quick reply "Decline"
   */
  public renderWhatsApp(invitation: Invitation): RenderedWhatsApp {
    return {
      bodyParameters: [
        invitation.recipient.name ?? 'there',
        invitation.metadata.inviterName,
        invitation.metadata.organizationId,
        invitation.metadata.role,
      ],
      buttons: [
        { type: 'url', urlSuffix: invitation.token },
        {
          type: 'quick_reply',
          payload: `${WHATSAPP_DECLINE_PAYLOAD_PREFIX}${invitation.id}`,
        },
      ],
    };
  }
}
