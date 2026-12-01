import { Inject, Injectable } from '@nestjs/common';
import { type OrganizationRole, Prisma, type PrismaClient } from '../../generated/prisma/client';
import { PRISMA_CLIENT } from '../tokens';
import { auditData, OrganizationStoreError, type RequestAuditContext } from './organization-store';
import { type TenantContext } from './review-store';

/** Invitations are valid for 72 hours (ADR-042). */
export const INVITATION_TTL_MS = 72 * 3_600_000;

const INVITATION_SELECT = {
  id: true,
  organizationId: true,
  email: true,
  role: true,
  createdAt: true,
  expiresAt: true,
  deliveredByEmail: true,
  organization: { select: { name: true, deletedAt: true } },
  invitedBy: { select: { displayName: true } },
} as const;

type InvitationRow = Prisma.OrganizationInvitationGetPayload<{ select: typeof INVITATION_SELECT }>;

function toInvitation(row: InvitationRow) {
  return {
    id: row.id,
    organizationId: row.organizationId,
    organizationName: row.organization.name,
    email: row.email,
    role: row.role,
    inviterName: row.invitedBy.displayName,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    deliveredByEmail: row.deliveredByEmail,
  };
}
export type InvitationRecord = ReturnType<typeof toInvitation>;

/** What the invitee's address already is on the platform; decides how an invitation is accepted. */
export type InviteeAccount = 'none' | 'passwordless' | 'active';

/** Pending: no outcome yet, not expired, organization still live. */
function pending(now: Date): Prisma.OrganizationInvitationWhereInput {
  return {
    acceptedAt: null,
    declinedAt: null,
    revokedAt: null,
    expiresAt: { gt: now },
    organization: { deletedAt: null },
  };
}

/** The plan's member limit (members plus pending invitations) and the refusal message (ADR-043). */
export interface MemberLimit {
  readonly maxMembers: number;
  readonly message: string;
}
const NO_MEMBER_LIMIT: MemberLimit = { maxMembers: Infinity, message: '' };
/** Resolves an organization's member limit when it is only known inside the transaction. */
export type MemberLimitResolver = (organizationId: string) => Promise<MemberLimit>;
const noMemberLimit: MemberLimitResolver = async () => NO_MEMBER_LIMIT;

/** Members plus pending invitations of an organization. */
async function seatsTaken(tx: Prisma.TransactionClient, organizationId: string, now: Date): Promise<number> {
  const [members, invitations] = await Promise.all([
    tx.organizationMember.count({ where: { organizationId } }),
    tx.organizationInvitation.count({ where: { organizationId, ...pending(now) } }),
  ]);
  return members + invitations;
}

/**
 * Accepting turns a pending invitation into a member, so the seat was already counted. This re-checks members
 * alone, which matters when the plan was lowered after inviting. Already being a member never needs room.
 */
async function assertRoomToJoin(
  tx: Prisma.TransactionClient,
  organizationId: string,
  userId: string | null,
  limits: MemberLimit,
): Promise<void> {
  if (!Number.isFinite(limits.maxMembers)) return;
  if (userId) {
    const member = await tx.organizationMember.findFirst({ where: { organizationId, userId }, select: { id: true } });
    if (member) return;
  }
  const members = await tx.organizationMember.count({ where: { organizationId } });
  if (members >= limits.maxMembers) throw new OrganizationStoreError('plan_limit', limits.message);
}

export type AcceptNewAccountResult =
  | { readonly status: 'accepted'; readonly userId: string; readonly organizationId: string }
  | { readonly status: 'sign_in_required' }
  | { readonly status: 'invalid' };

/**
 * Organization invitations (ADR-042). Membership starts only when the invitee accepts. Every state change
 * is a compare-and-set on "still pending", so an invitation is accepted, declined or revoked at most once
 * even under concurrent requests. Tokens are stored as SHA-256 hashes only.
 */
@Injectable()
export class InvitationStore {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: PrismaClient) {}

  // ---------------- organization side (tenant-scoped) ----------------

  async listPending(tenant: TenantContext, now = new Date()): Promise<InvitationRecord[]> {
    const rows = await this.prisma.organizationInvitation.findMany({
      where: { organizationId: tenant.organizationId, ...pending(now) },
      select: INVITATION_SELECT,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return rows.map(toInvitation);
  }

  async getPending(tenant: TenantContext, invitationId: string, now = new Date()): Promise<InvitationRecord | null> {
    const row = await this.prisma.organizationInvitation.findFirst({
      where: { id: invitationId, organizationId: tenant.organizationId, ...pending(now) },
      select: INVITATION_SELECT,
    });
    return row ? toInvitation(row) : null;
  }

  /**
   * Creates an invitation. Refused when the address already belongs to a member. An earlier pending
   * invitation of the same address to this organization is revoked, so each address has at most one.
   */
  async create(
    tenant: TenantContext,
    input: { email: string; role: OrganizationRole },
    audit: RequestAuditContext,
    now = new Date(),
    limits: MemberLimit = NO_MEMBER_LIMIT,
  ): Promise<InvitationRecord> {
    const email = input.email.trim().toLowerCase();
    return this.prisma.$transaction(
      async (tx) => {
        const member = await tx.organizationMember.findFirst({
          where: { organizationId: tenant.organizationId, user: { email } },
          select: { id: true },
        });
        if (member) throw new OrganizationStoreError('already_member', 'This person is already a member');
        await tx.organizationInvitation.updateMany({
          where: { organizationId: tenant.organizationId, email, acceptedAt: null, declinedAt: null, revokedAt: null },
          data: { revokedAt: now },
        });
        // Members plus pending invitations, after the revoke above (a re-invite replaces, never adds).
        if (Number.isFinite(limits.maxMembers)) {
          const taken = await seatsTaken(tx, tenant.organizationId, now);
          if (taken >= limits.maxMembers) throw new OrganizationStoreError('plan_limit', limits.message);
        }
        const row = await tx.organizationInvitation.create({
          data: {
            organizationId: tenant.organizationId,
            email,
            role: input.role,
            invitedById: audit.actorUserId,
            expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
          },
          select: INVITATION_SELECT,
        });
        await tx.auditLog.create({
          data: auditData(tenant.organizationId, audit, 'invitation.created', 'invitation', row.id, {
            role: input.role,
          }),
        });
        return toInvitation(row);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  /** Revokes a pending invitation; its link stops working. False when it was not pending. */
  async revoke(tenant: TenantContext, invitationId: string, audit: RequestAuditContext, now = new Date()) {
    return this.prisma.$transaction(async (tx) => {
      const result = await tx.organizationInvitation.updateMany({
        where: { id: invitationId, organizationId: tenant.organizationId, ...pending(now) },
        data: { revokedAt: now, tokenHash: null },
      });
      if (result.count !== 1) return false;
      await tx.auditLog.create({
        data: auditData(tenant.organizationId, audit, 'invitation.revoked', 'invitation', invitationId, {}),
      });
      return true;
    });
  }

  /** Records that an admin resent an invitation (the new link is minted separately). */
  async auditResend(tenant: TenantContext, invitationId: string, audit: RequestAuditContext): Promise<void> {
    await this.prisma.auditLog.create({
      data: auditData(tenant.organizationId, audit, 'invitation.resent', 'invitation', invitationId, {}),
    });
  }

  // ---------------- links ----------------

  /**
   * Stores the hash of a new link token for a pending invitation, replacing (and so voiding) the previous
   * one. `deliveredByEmail` is set only by the mail worker. False when the invitation is no longer pending.
   */
  async setToken(invitationId: string, tokenHash: string, deliveredByEmail: boolean, now = new Date()) {
    const result = await this.prisma.organizationInvitation.updateMany({
      where: { id: invitationId, ...pending(now) },
      data: { tokenHash, deliveredByEmail },
    });
    return result.count === 1;
  }

  /** Pending invitation behind a link, with what the invitee's address already is on the platform. */
  async findByToken(
    tokenHash: string,
    now = new Date(),
  ): Promise<(InvitationRecord & { inviteeAccount: InviteeAccount }) | null> {
    const row = await this.prisma.organizationInvitation.findFirst({
      where: { tokenHash, ...pending(now) },
      select: INVITATION_SELECT,
    });
    if (!row) return null;
    return { ...toInvitation(row), inviteeAccount: await this.accountState(this.prisma, row.email) };
  }

  /** For the mail worker: the pending invitation and whether its address has an active account. */
  async findForMail(invitationId: string, now = new Date()) {
    const row = await this.prisma.organizationInvitation.findFirst({
      where: { id: invitationId, ...pending(now) },
      select: INVITATION_SELECT,
    });
    if (!row) return null;
    return { ...toInvitation(row), inviteeAccount: await this.accountState(this.prisma, row.email) };
  }

  // ---------------- invitee side ----------------

  /** Pending invitations for an address (the signed-in account's own). */
  async listForEmail(email: string, now = new Date()): Promise<InvitationRecord[]> {
    const rows = await this.prisma.organizationInvitation.findMany({
      where: { email: email.trim().toLowerCase(), ...pending(now) },
      select: INVITATION_SELECT,
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map(toInvitation);
  }

  async countForEmail(email: string, now = new Date()): Promise<number> {
    return this.prisma.organizationInvitation.count({ where: { email: email.trim().toLowerCase(), ...pending(now) } });
  }

  /**
   * A signed-in account accepts an invitation addressed to its own e-mail. Starts the membership (unless
   * the account already is a member). Null when the invitation is not pending or not addressed to it.
   */
  async acceptAsUser(
    invitationId: string,
    user: { id: string; email: string },
    context: { requestId?: string | null; ipAddress?: string | null },
    now = new Date(),
    limitFor: MemberLimitResolver = noMemberLimit,
  ): Promise<{ organizationId: string } | null> {
    return this.prisma.$transaction(
      async (tx) => {
        const invitation = await tx.organizationInvitation.findFirst({
          where: { id: invitationId, email: user.email.toLowerCase(), ...pending(now) },
          select: { id: true, organizationId: true, role: true },
        });
        if (!invitation) return null;
        await assertRoomToJoin(tx, invitation.organizationId, user.id, await limitFor(invitation.organizationId));
        if (!(await this.claim(tx, invitation.id, user.id, now))) return null;
        await this.join(tx, invitation, user.id, { actorUserId: user.id, ...context });
        return { organizationId: invitation.organizationId };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  /** The invitee declines. False when the invitation is not pending or not addressed to this account. */
  async declineAsUser(
    invitationId: string,
    user: { id: string; email: string },
    context: { requestId?: string | null; ipAddress?: string | null },
    now = new Date(),
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const invitation = await tx.organizationInvitation.findFirst({
        where: { id: invitationId, email: user.email.toLowerCase(), ...pending(now) },
        select: { id: true, organizationId: true },
      });
      if (!invitation) return false;
      const result = await tx.organizationInvitation.updateMany({
        where: { id: invitation.id, acceptedAt: null, declinedAt: null, revokedAt: null },
        data: { declinedAt: now, tokenHash: null },
      });
      if (result.count !== 1) return false;
      await tx.auditLog.create({
        data: auditData(
          invitation.organizationId,
          { actorUserId: user.id, ...context },
          'invitation.declined',
          'invitation',
          invitation.id,
          {},
        ),
      });
      return true;
    });
  }

  /**
   * Accepts through the link for an address without an active account: creates the account (or finishes
   * a passwordless one), sets the password, accepts and starts the membership, in one transaction. A link
   * that arrived by e-mail also verifies the address. An address with an active account must sign in
   * instead: a link never replaces an existing password.
   */
  async acceptWithNewAccount(
    tokenHash: string,
    account: { displayName: string; passwordHash: string },
    context: { requestId?: string | null; ipAddress?: string | null },
    now = new Date(),
    limitFor: MemberLimitResolver = noMemberLimit,
  ): Promise<AcceptNewAccountResult> {
    return this.prisma.$transaction(
      async (tx) => {
        const invitation = await tx.organizationInvitation.findFirst({
          where: { tokenHash, ...pending(now) },
          select: { id: true, organizationId: true, role: true, email: true, deliveredByEmail: true },
        });
        if (!invitation) return { status: 'invalid' };
        const existing = await tx.user.findUnique({
          where: { email: invitation.email },
          select: { id: true, passwordHash: true, deletedAt: true },
        });
        if (existing?.deletedAt) return { status: 'invalid' };
        if (existing?.passwordHash) return { status: 'sign_in_required' };
        await assertRoomToJoin(
          tx,
          invitation.organizationId,
          existing?.id ?? null,
          await limitFor(invitation.organizationId),
        );

        const credentials = {
          displayName: account.displayName,
          passwordHash: account.passwordHash,
          passwordChangedAt: now,
          ...(invitation.deliveredByEmail ? { emailVerifiedAt: now } : {}),
        };
        const user = existing
          ? await tx.user.update({ where: { id: existing.id }, data: credentials, select: { id: true } })
          : await tx.user.create({ data: { email: invitation.email, ...credentials }, select: { id: true } });
        // Any setup link the account still had is void: it now has a password.
        await tx.userSetupToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: now } });
        if (!(await this.claim(tx, invitation.id, user.id, now))) return { status: 'invalid' };
        await this.join(tx, invitation, user.id, { actorUserId: user.id, ...context });
        return { status: 'accepted', userId: user.id, organizationId: invitation.organizationId };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  // ---------------- helpers ----------------

  /** Compare-and-set to accepted; the link is consumed with it. */
  private async claim(tx: Prisma.TransactionClient, invitationId: string, userId: string, now: Date) {
    const result = await tx.organizationInvitation.updateMany({
      where: { id: invitationId, acceptedAt: null, declinedAt: null, revokedAt: null },
      data: { acceptedAt: now, acceptedById: userId, tokenHash: null },
    });
    return result.count === 1;
  }

  /** Starts the membership (if not already a member) and audits the acceptance. */
  private async join(
    tx: Prisma.TransactionClient,
    invitation: { id: string; organizationId: string; role: OrganizationRole },
    userId: string,
    audit: RequestAuditContext,
  ): Promise<void> {
    const member = await tx.organizationMember.findFirst({
      where: { organizationId: invitation.organizationId, userId },
      select: { id: true },
    });
    if (!member) {
      await tx.organizationMember.create({
        data: { organizationId: invitation.organizationId, userId, role: invitation.role },
      });
      await tx.auditLog.create({
        data: auditData(invitation.organizationId, audit, 'member.added', 'user', userId, {
          role: invitation.role,
          invitationId: invitation.id,
        }),
      });
    }
    await tx.auditLog.create({
      data: auditData(invitation.organizationId, audit, 'invitation.accepted', 'invitation', invitation.id, {
        alreadyMember: member !== null,
      }),
    });
  }

  private async accountState(db: Pick<PrismaClient, 'user'>, email: string): Promise<InviteeAccount> {
    const user = await db.user.findFirst({ where: { email, deletedAt: null }, select: { passwordHash: true } });
    if (!user) return 'none';
    return user.passwordHash ? 'active' : 'passwordless';
  }
}
