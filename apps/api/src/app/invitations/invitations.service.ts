import { InvitationStore, type InvitationRecord } from '@acra/database';
import { MailQueueProducer } from '@acra/queue';
import { generateToken, hashToken } from '@acra/security';
import {
  type AcceptInvitationResponse,
  type CreateInvitationRequest,
  type Invitation,
  type InvitationLookupResponse,
  type InvitationSentResponse,
  type MyInvitation,
} from '@acra/shared-contracts';
import { type OrganizationRole } from '@acra/shared-types';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { API_CONFIG, type ApiConfig, dashboardUrl } from '../api-config';
import { type AuthContext, hasRole, type MembershipContext } from '../auth/auth-context';
import { hashPassword } from '../auth/password';
import { mapErrors } from '../common/domain-errors';
import { RATE_LIMITER } from '../common/rate-limit/rate-limit.service';
import { type RateLimiter } from '../common/rate-limit/rate-limiter';
import { audit, type RequestMeta, tenant } from '../organizations/organizations.service';
import { PlanLimitsService } from '../plans/plan-limits.service';

/** Each organization may send at most this many invitations (new or resent) per day (ADR-042). */
export const INVITES_PER_ORGANIZATION = 50;
/**
 * And each account at most this many across all its organizations: anyone can create organizations, so a
 * per-organization budget alone would let one account mail without limit.
 */
export const INVITES_PER_INVITER = 100;
export const INVITE_WINDOW_MS = 24 * 3_600_000;
/** Link-based acceptance, like password setup: per client IP. */
const ACCEPT_PER_IP = 20;
const ACCEPT_WINDOW_MS = 15 * 60_000;

const INVALID_LINK = 'This invitation link is invalid, expired or already used';

const iso = (date: Date) => date.toISOString();

function toInvitation(i: InvitationRecord): Invitation {
  return {
    id: i.id,
    email: i.email,
    role: i.role,
    inviterName: i.inviterName,
    createdAt: iso(i.createdAt),
    expiresAt: iso(i.expiresAt),
  };
}

function toMine(i: InvitationRecord): MyInvitation {
  return {
    id: i.id,
    organizationName: i.organizationName,
    role: i.role,
    inviterName: i.inviterName,
    expiresAt: iso(i.expiresAt),
  };
}

/** Only an OWNER may invite an OWNER; ADMIN invites everyone else (same rule as managing members). */
function assertCanInvite(actor: OrganizationRole, role: OrganizationRole): void {
  if (!hasRole(actor, 'ADMIN')) throw new ForbiddenException('Inviting people requires the ADMIN role or higher');
  if (role === 'OWNER' && actor !== 'OWNER') throw new ForbiddenException('Only an owner can invite owners');
}

/**
 * Organization invitations (ADR-042). Membership starts only when the invitee accepts: through a link
 * for an address without an account, or signed in for an existing account. Links are e-mailed by the
 * worker when mail is configured, otherwise shown once to the inviting admin.
 */
@Injectable()
export class InvitationsService {
  constructor(
    @Inject(InvitationStore) private readonly store: InvitationStore,
    @Inject(MailQueueProducer) private readonly mail: MailQueueProducer,
    @Inject(RATE_LIMITER) private readonly limits: RateLimiter,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(PlanLimitsService) private readonly planLimits: PlanLimitsService,
  ) {}

  // ---------------- organization side ----------------

  async list(membership: MembershipContext): Promise<Invitation[]> {
    return (await this.store.listPending(tenant(membership))).map(toInvitation);
  }

  async invite(
    auth: AuthContext,
    membership: MembershipContext,
    input: CreateInvitationRequest,
    meta: RequestMeta,
  ): Promise<InvitationSentResponse> {
    assertCanInvite(membership.role, input.role);
    await this.consumeBudget(auth, membership);
    const memberLimit = await this.planLimits.memberLimit(tenant(membership));
    const invitation = await mapErrors(() =>
      this.store.create(tenant(membership), input, audit(auth, meta), new Date(), memberLimit),
    );
    return this.send(invitation, meta);
  }

  async resend(
    auth: AuthContext,
    membership: MembershipContext,
    invitationId: string,
    meta: RequestMeta,
  ): Promise<InvitationSentResponse> {
    const invitation = await this.pending(membership, invitationId);
    assertCanInvite(membership.role, invitation.role);
    await this.consumeBudget(auth, membership);
    await this.store.auditResend(tenant(membership), invitation.id, audit(auth, meta));
    return this.send(invitation, meta);
  }

  async revoke(auth: AuthContext, membership: MembershipContext, invitationId: string, meta: RequestMeta) {
    const invitation = await this.pending(membership, invitationId);
    assertCanInvite(membership.role, invitation.role);
    if (!(await this.store.revoke(tenant(membership), invitation.id, audit(auth, meta)))) {
      throw new NotFoundException('Invitation not found');
    }
  }

  // ---------------- invitee side ----------------

  /** Pending invitations addressed to the signed-in account's e-mail. */
  async mine(auth: AuthContext): Promise<MyInvitation[]> {
    return (await this.store.listForEmail(auth.email)).map(toMine);
  }

  async accept(auth: AuthContext, invitationId: string, meta: RequestMeta): Promise<AcceptInvitationResponse> {
    const accepted = await mapErrors(() =>
      this.store.acceptAsUser(
        invitationId,
        { id: auth.userId, email: auth.email },
        meta,
        new Date(),
        (organizationId) => this.planLimits.memberLimit({ organizationId }),
      ),
    );
    if (!accepted) throw new NotFoundException('Invitation not found');
    return accepted;
  }

  async decline(auth: AuthContext, invitationId: string, meta: RequestMeta): Promise<void> {
    if (!(await this.store.declineAsUser(invitationId, { id: auth.userId, email: auth.email }, meta))) {
      throw new NotFoundException('Invitation not found');
    }
  }

  /** What a link is for. Only the link holder learns whether the address already has an account. */
  async lookup(token: string, meta: RequestMeta): Promise<InvitationLookupResponse> {
    await this.consumeAcceptBudget(meta);
    const invitation = await this.store.findByToken(hashToken(token));
    if (!invitation) throw new NotFoundException(INVALID_LINK);
    return {
      organizationName: invitation.organizationName,
      role: invitation.role,
      inviterName: invitation.inviterName,
      email: invitation.email,
      expiresAt: iso(invitation.expiresAt),
      next: invitation.inviteeAccount === 'active' ? 'sign_in' : 'create_account',
    };
  }

  /** Accepts through the link, creating the account (or finishing a passwordless one). */
  async acceptWithNewAccount(
    input: { token: string; displayName: string; password: string },
    meta: RequestMeta,
  ): Promise<AcceptInvitationResponse> {
    await this.consumeAcceptBudget(meta);
    const result = await mapErrors(async () =>
      this.store.acceptWithNewAccount(
        hashToken(input.token),
        { displayName: input.displayName, passwordHash: await hashPassword(input.password) },
        meta,
        new Date(),
        (organizationId) => this.planLimits.memberLimit({ organizationId }),
      ),
    );
    if (result.status === 'sign_in_required') {
      throw new ConflictException('This address already has an account. Sign in to accept the invitation.');
    }
    if (result.status === 'invalid') throw new NotFoundException(INVALID_LINK);
    return { organizationId: result.organizationId };
  }

  // ---------------- helpers ----------------

  private async pending(membership: MembershipContext, invitationId: string): Promise<InvitationRecord> {
    const invitation = await this.store.getPending(tenant(membership), invitationId);
    if (!invitation) throw new NotFoundException('Invitation not found');
    return invitation;
  }

  /** E-mails the invitation (the worker mints the link) or mints a link to show once. */
  private async send(invitation: InvitationRecord, meta: RequestMeta): Promise<InvitationSentResponse> {
    if (this.config.MAIL_ENABLED) {
      await this.mail.enqueue({
        purpose: 'invitation',
        invitationId: invitation.id,
        correlationId: randomUUID(),
        requestId: meta.requestId,
      });
      return { invitation: toInvitation(invitation), emailed: true, link: null };
    }
    const token = generateToken();
    if (!(await this.store.setToken(invitation.id, hashToken(token), false))) {
      throw new NotFoundException('Invitation not found');
    }
    return {
      invitation: toInvitation(invitation),
      emailed: false,
      // Token in the fragment: never sent to servers, proxies or Referer headers (ADR-035).
      link: {
        inviteUrl: `${dashboardUrl(this.config)}/invitations/accept#token=${token}`,
        expiresAt: iso(invitation.expiresAt),
      },
    };
  }

  private async consumeBudget(auth: AuthContext, membership: MembershipContext): Promise<void> {
    const byInviter = await this.limits.consume('invite-user', auth.userId, INVITES_PER_INVITER, INVITE_WINDOW_MS);
    if (!byInviter.allowed) {
      throw new HttpException('You sent too many invitations today.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const byOrganization = await this.limits.consume(
      'invite-org',
      membership.organizationId,
      INVITES_PER_ORGANIZATION,
      INVITE_WINDOW_MS,
    );
    if (!byOrganization.allowed) {
      throw new HttpException('This organization sent too many invitations today.', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private async consumeAcceptBudget(meta: RequestMeta): Promise<void> {
    const budget = await this.limits.consume(
      'invite-accept-ip',
      meta.ipAddress ?? 'unknown',
      ACCEPT_PER_IP,
      ACCEPT_WINDOW_MS,
    );
    if (!budget.allowed) throw new HttpException('Too many attempts. Try again later.', HttpStatus.TOO_MANY_REQUESTS);
  }
}
