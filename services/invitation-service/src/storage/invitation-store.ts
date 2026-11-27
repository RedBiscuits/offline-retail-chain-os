import type {
  Invitation,
  InvitationDeliveryLog,
  InvitationId,
  InvitationStatus,
} from '../types/invitation.types.js';

export type NewInvitation = Omit<Invitation, 'version'>;

/**
 * Invitation persistence. All modifications go through `compareAndSet`, so a
 * write based on stale data can never overwrite a concurrent change (e.g. a
 * resend finishing after the recipient accepted).
 */
export interface IInvitationStore {
  /** Inserts a new invitation at version 1. Throws if the id or token already exists. */
  insert(invitation: NewInvitation): Promise<Invitation>;
  findById(id: InvitationId): Promise<Invitation | null>;
  findByToken(token: string): Promise<Invitation | null>;
  /**
   * Atomically replaces the invitation only if its stored version still equals
   * `expectedVersion`, then increments the version. Returns the stored
   * invitation, or `null` when it was modified (or deleted) in the meantime.
   * SQL equivalent: `UPDATE ... SET ..., version = version + 1
   *                  WHERE id = $1 AND version = $2 RETURNING *`.
   */
  compareAndSet(expectedVersion: number, next: Invitation): Promise<Invitation | null>;
  list(filter?: { organizationId?: string; status?: InvitationStatus }): Promise<readonly Invitation[]>;
  saveDeliveryLog(log: InvitationDeliveryLog): Promise<void>;
  getDeliveryLogs(invitationId: InvitationId): Promise<readonly InvitationDeliveryLog[]>;
  clear(): Promise<void>;
}

export class InMemoryInvitationStore implements IInvitationStore {
  private readonly invitationsById = new Map<string, Invitation>();
  private readonly invitationsByToken = new Map<string, string>();
  private readonly deliveryLogs = new Map<string, InvitationDeliveryLog[]>();

  // Each method performs its check and write without awaiting in between, so
  // on Node's single thread every operation is atomic.

  public async insert(invitation: NewInvitation): Promise<Invitation> {
    if (this.invitationsById.has(invitation.id)) {
      throw new Error(`Invitation "${invitation.id}" already exists`);
    }
    if (this.invitationsByToken.has(invitation.token)) {
      throw new Error('Invitation token already in use');
    }
    const stored: Invitation = { ...invitation, version: 1 };
    this.invitationsById.set(stored.id, stored);
    this.invitationsByToken.set(stored.token, stored.id);
    return { ...stored };
  }

  public async findById(id: InvitationId): Promise<Invitation | null> {
    const inv = this.invitationsById.get(id);
    return inv ? { ...inv } : null;
  }

  public async findByToken(token: string): Promise<Invitation | null> {
    const id = this.invitationsByToken.get(token);
    if (!id) return null;
    return this.findById(id);
  }

  public async compareAndSet(
    expectedVersion: number,
    next: Invitation,
  ): Promise<Invitation | null> {
    const current = this.invitationsById.get(next.id);
    if (!current || current.version !== expectedVersion) {
      return null;
    }
    if (next.token !== current.token) {
      throw new Error('An invitation token cannot be changed');
    }
    const stored: Invitation = { ...next, version: current.version + 1 };
    this.invitationsById.set(stored.id, stored);
    return { ...stored };
  }

  public async list(filter?: { organizationId?: string; status?: InvitationStatus }): Promise<readonly Invitation[]> {
    let results = Array.from(this.invitationsById.values());

    if (filter?.organizationId) {
      results = results.filter((inv) => inv.metadata.organizationId === filter.organizationId);
    }

    if (filter?.status) {
      results = results.filter((inv) => inv.status === filter.status);
    }

    return results.map((inv) => ({ ...inv }));
  }

  public async saveDeliveryLog(log: InvitationDeliveryLog): Promise<void> {
    const logs = this.deliveryLogs.get(log.invitationId) ?? [];
    logs.push({ ...log });
    this.deliveryLogs.set(log.invitationId, logs);
  }

  public async getDeliveryLogs(invitationId: InvitationId): Promise<readonly InvitationDeliveryLog[]> {
    const logs = this.deliveryLogs.get(invitationId) ?? [];
    return [...logs];
  }

  public async clear(): Promise<void> {
    this.invitationsById.clear();
    this.invitationsByToken.clear();
    this.deliveryLogs.clear();
  }
}
