import { describe, expect, it } from 'vitest';
import { TwilioSmsFacade } from '../../src/providers/sms/twilio.facade.js';

describe('TwilioSmsFacade', () => {
  it('should successfully send SMS in mock mode', async () => {
    const facade = new TwilioSmsFacade();
    const result = await facade.sendSms({
      to: '+14155552671',
      body: 'Your invitation code is 123456',
    });

    expect(result.success).toBe(true);
    expect(result.channel).toBe('SMS');
    expect(result.provider).toBe('twilio');
    expect(result.messageId).toMatch(/^SM_/);
    expect(facade.getSentMessages()).toHaveLength(1);
    expect(facade.getSentMessages()[0]?.to).toBe('+14155552671');
  });

  it('should reject invalid phone numbers not in E.164 format', async () => {
    const facade = new TwilioSmsFacade();
    const result = await facade.sendSms({
      to: 'invalid-phone-555',
      body: 'Hello',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Invalid E.164 phone number');
    expect(facade.getSentMessages()).toHaveLength(0);
  });

  it('should simulate delivery failure when recipient ends with 000000', async () => {
    const facade = new TwilioSmsFacade();
    const result = await facade.sendSms({
      to: '+14150000000',
      body: 'Will fail',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Twilio mock delivery failure');
    expect(facade.getSentMessages()).toHaveLength(0);
  });

  it('should clear sent SMS records', async () => {
    const facade = new TwilioSmsFacade();
    await facade.sendSms({
      to: '+14155551234',
      body: 'Clear me',
    });
    expect(facade.getSentMessages()).toHaveLength(1);

    facade.clearSentMessages();
    expect(facade.getSentMessages()).toHaveLength(0);
  });
});
