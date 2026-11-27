import { describe, expect, it } from 'vitest';
import { EmailProviderFactory } from '../../src/providers/email/email-factory.js';
import { SendgridEmailStrategy } from '../../src/providers/email/sendgrid.strategy.js';
import { SmtpEmailStrategy } from '../../src/providers/email/smtp.strategy.js';

describe('Email Provider Strategies & Factory', () => {
  describe('SendgridEmailStrategy', () => {
    it('should successfully send an email in mock mode', async () => {
      const strategy = new SendgridEmailStrategy();
      const result = await strategy.send({
        to: 'email@example.com',
        subject: 'Invitation',
        htmlBody: '<p>Welcome</p>',
        textBody: 'Welcome',
      });

      expect(result.success).toBe(true);
      expect(result.channel).toBe('EMAIL');
      expect(result.provider).toBe('sendgrid');
      expect(result.messageId).toMatch(/^sg_/);
      expect(strategy.getSentMessages()).toHaveLength(1);
      expect(strategy.getSentMessages()[0]?.payload.to).toBe('email@example.com');
    });

    it('should fail when recipient has invalid email format', async () => {
      const strategy = new SendgridEmailStrategy();
      const result = await strategy.send({
        to: 'invalid-email',
        subject: 'Fail',
        htmlBody: '<p>Fail</p>',
        textBody: 'Fail',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid email address');
      expect(strategy.getSentMessages()).toHaveLength(0);
    });

    it('should clear sent messages buffer', async () => {
      const strategy = new SendgridEmailStrategy();
      await strategy.send({
        to: 'email@example.com',
        subject: 'Test',
        htmlBody: 'test',
        textBody: 'test',
      });
      expect(strategy.getSentMessages()).toHaveLength(1);

      strategy.clearSentMessages();
      expect(strategy.getSentMessages()).toHaveLength(0);
    });
  });

  describe('SmtpEmailStrategy', () => {
    it('should successfully send an email via SMTP mock', async () => {
      const strategy = new SmtpEmailStrategy('localhost', 1025);
      const result = await strategy.send({
        to: 'developeemail@example.com',
        subject: 'SMTP Invite',
        htmlBody: '<p>SMTP Body</p>',
        textBody: 'SMTP Body',
      });

      expect(result.success).toBe(true);
      expect(result.provider).toBe('smtp');
      expect(result.messageId).toMatch(/^smtp_/);
      expect(strategy.getSentMessages()).toHaveLength(1);
    });

    it('should reject invalid recipient email in SMTP', async () => {
      const strategy = new SmtpEmailStrategy();
      const result = await strategy.send({
        to: 'no-at-sign',
        subject: 'Fail',
        htmlBody: 'Fail',
        textBody: 'Fail',
      });

      expect(result.success).toBe(false);
      expect(strategy.getSentMessages()).toHaveLength(0);
    });
  });

  describe('EmailProviderFactory', () => {
    it('should provide default SendGrid strategy', () => {
      const factory = new EmailProviderFactory();
      const strategy = factory.getStrategy();

      expect(strategy.providerName).toBe('sendgrid');
    });

    it('should retrieve SMTP strategy by name', () => {
      const factory = new EmailProviderFactory();
      const strategy = factory.getStrategy('smtp');

      expect(strategy.providerName).toBe('smtp');
    });

    it('should allow registering and using custom strategies', async () => {
      const factory = new EmailProviderFactory();
      factory.register('custom-mail', {
        providerName: 'custom-mail',
        send: async (_p) => ({
          success: true,
          messageId: 'custom_123',
          provider: 'custom-mail',
          channel: 'EMAIL',
          timestamp: Date.now(),
        }),
      });

      const customStrategy = factory.getStrategy('custom-mail');
      expect(customStrategy.providerName).toBe('custom-mail');

      const result = await customStrategy.send({
        to: 'email@example.com',
        subject: 'Hi',
        htmlBody: 'body',
        textBody: 'body',
      });
      expect(result.messageId).toBe('custom_123');
    });

    it('should throw when asking for an unknown provider', () => {
      const factory = new EmailProviderFactory();
      expect(() => factory.getStrategy('unknown-service')).toThrow(
        /Email provider "unknown-service" is not registered/,
      );
    });
  });
});
