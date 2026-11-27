import type { EmailConfig } from '../../config/index.js';
import type { IEmailStrategy } from './email-strategy.interface.js';
import { SendgridEmailStrategy } from './sendgrid.strategy.js';
import { SmtpEmailStrategy } from './smtp.strategy.js';

export type SupportedEmailProvider = 'sendgrid' | 'smtp';

export class EmailProviderFactory {
  private readonly registry = new Map<string, IEmailStrategy>();
  private readonly defaultProvider: SupportedEmailProvider;

  constructor(config?: EmailConfig) {
    this.defaultProvider = config?.defaultProvider ?? 'sendgrid';
    this.register('sendgrid', new SendgridEmailStrategy(config?.sendgridApiKey, true));
    this.register('smtp', new SmtpEmailStrategy(config?.smtpHost, config?.smtpPort));
  }

  public register(name: string, strategy: IEmailStrategy): void {
    this.registry.set(name.toLowerCase(), strategy);
  }

  public getStrategy(name?: string): IEmailStrategy {
    const key = (name ?? this.defaultProvider).toLowerCase();
    const strategy = this.registry.get(key);

    if (!strategy) {
      throw new Error(
        `Email provider "${name}" is not registered. Available: ${Array.from(this.registry.keys()).join(', ')}`,
      );
    }

    return strategy;
  }

  public listProviders(): readonly string[] {
    return Array.from(this.registry.keys());
  }
}
