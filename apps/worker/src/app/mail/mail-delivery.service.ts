import { AuthStore, InvitationStore } from '@acra/database';
import {
  accountExistsMail,
  invitationMail,
  type MailAddress,
  type MailDeliveryError,
  type Mailer,
  passwordResetMail,
  type RenderedMail,
  signupVerificationMail,
} from '@acra/mail';
import { type SendMailJob, type UserMailPurpose } from '@acra/queue';
import { generateToken, hashToken } from '@acra/security';
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { MAIL_SETTINGS, MAILER, type WorkerMailSettings } from '../worker-config';

/** Reset links are short-lived: they replace a password, and the mail may sit in an inbox for long. */
export const RESET_LINK_TTL_MS = 2 * 3_600_000;
/** Sign-up links (ADR-041) give a day: the person is waiting for them, but may finish later. */
export const SIGNUP_LINK_TTL_MS = 24 * 3_600_000;

type SkipReason = 'mail_disabled' | 'user_not_found' | 'invitation_not_pending';

export type MailOutcome =
  { readonly status: 'sent'; readonly messageId: string } | { readonly status: 'skipped'; readonly reason: SkipReason };

const ROLE_LABELS: Readonly<Record<string, string>> = {
  OWNER: 'Owner',
  ADMIN: 'Admin',
  MEMBER: 'Member',
  VIEWER: 'Viewer',
};

/** A rendered message, its recipient, and the account it concerns (if any) for the audit log. */
interface Prepared {
  readonly to: MailAddress;
  readonly content: RenderedMail;
  readonly userId: string | null;
}

/**
 * Delivers transactional mail from ids only (ADR-040). Re-loads the records, mints any single-use token
 * here (only its hash is stored), renders the template and sends it. The raw token exists only in this
 * function and in the message; it is never logged, returned or written anywhere else.
 */
@Injectable()
export class MailDeliveryService implements OnModuleDestroy {
  private readonly logger = new Logger(MailDeliveryService.name);

  constructor(
    @Inject(AuthStore) private readonly store: AuthStore,
    @Inject(InvitationStore) private readonly invitations: InvitationStore,
    @Inject(MAILER) private readonly mailer: Mailer | null,
    @Inject(MAIL_SETTINGS) private readonly settings: WorkerMailSettings | null,
  ) {}

  async deliver(job: SendMailJob, now = new Date()): Promise<MailOutcome> {
    if (!this.mailer || !this.settings) {
      // The API does not enqueue mail without configuration; a job left over from a reconfiguration is dropped.
      this.logger.warn({ purpose: job.purpose, correlationId: job.correlationId }, 'Mail is not configured');
      return this.skipped(job, 'mail_disabled');
    }
    const prepared =
      job.purpose === 'invitation'
        ? await this.prepareInvitation(job.invitationId, this.settings, now)
        : await this.prepareForUser(job.purpose, job.userId, this.settings, now);
    if ('skip' in prepared) return this.skipped(job, prepared.skip);

    const receipt = await this.mailer.send({ to: prepared.to, ...prepared.content });
    await this.store.audit({
      action: 'mail.sent',
      userId: prepared.userId,
      actor: 'system',
      requestId: job.requestId,
      metadata: {
        ...subjectOf(job),
        purpose: job.purpose,
        correlationId: job.correlationId,
        messageId: receipt.messageId,
      },
    });
    this.logger.log({ purpose: job.purpose, correlationId: job.correlationId }, 'Mail sent');
    return { status: 'sent', messageId: receipt.messageId };
  }

  /** Audits a delivery that will not be retried (permanent rejection or retries exhausted). */
  async recordFailure(job: SendMailJob, error: MailDeliveryError): Promise<void> {
    await this.store.audit({
      action: 'mail.failed',
      userId: job.purpose === 'invitation' ? null : job.userId,
      actor: 'system',
      requestId: job.requestId,
      metadata: {
        ...subjectOf(job),
        purpose: job.purpose,
        correlationId: job.correlationId,
        permanent: error.permanent,
        reason: error.message,
      },
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.mailer?.close();
  }

  private async prepareForUser(
    purpose: UserMailPurpose,
    userId: string,
    settings: WorkerMailSettings,
    now: Date,
  ): Promise<Prepared | { skip: SkipReason }> {
    const user = await this.store.findUserById(userId);
    if (!user) return { skip: 'user_not_found' };
    return {
      to: { address: user.email, name: user.displayName },
      content: await this.render(purpose, user, settings, now),
      userId: user.id,
    };
  }

  /**
   * Invitations (ADR-042) go to the invited address, which may have no account yet. The link token is
   * stored on the invitation and replaces any earlier one, so a resend voids the previous mail's link.
   */
  private async prepareInvitation(
    invitationId: string,
    settings: WorkerMailSettings,
    now: Date,
  ): Promise<Prepared | { skip: SkipReason }> {
    const invitation = await this.invitations.findForMail(invitationId, now);
    if (!invitation) return { skip: 'invitation_not_pending' };
    const token = generateToken();
    if (!(await this.invitations.setToken(invitation.id, hashToken(token), true, now))) {
      return { skip: 'invitation_not_pending' };
    }
    const hoursLeft = Math.max(1, Math.round((invitation.expiresAt.getTime() - now.getTime()) / 3_600_000));
    return {
      to: { address: invitation.email },
      content: invitationMail({
        inviterName: invitation.inviterName,
        organizationName: invitation.organizationName,
        roleLabel: ROLE_LABELS[invitation.role] ?? invitation.role,
        // Token in the fragment, like setup links: never sent to servers or Referer headers.
        link: `${settings.dashboardUrl}/invitations/accept#token=${token}`,
        expiresInHours: hoursLeft,
        newAccount: invitation.inviteeAccount !== 'active',
      }),
      userId: null,
    };
  }

  private async render(
    purpose: UserMailPurpose,
    user: { id: string; displayName: string; passwordHash: string | null },
    settings: WorkerMailSettings,
    now: Date,
  ): Promise<RenderedMail> {
    switch (purpose) {
      case 'password_reset':
        return passwordResetMail({
          displayName: user.displayName,
          link: await this.mintLink(user.id, 'RESET', RESET_LINK_TTL_MS, settings, now),
          expiresInHours: RESET_LINK_TTL_MS / 3_600_000,
        });
      case 'signup_verification':
        // Finished in the meantime (e.g. from an earlier sign-up mail): a new link would only be a
        // second way to replace the password, so send the neutral notice instead (ADR-041).
        if (user.passwordHash) return this.render('account_exists', user, settings, now);
        return signupVerificationMail({
          displayName: user.displayName,
          link: await this.mintLink(user.id, 'SIGNUP', SIGNUP_LINK_TTL_MS, settings, now),
          expiresInHours: SIGNUP_LINK_TTL_MS / 3_600_000,
        });
      case 'account_exists':
        return accountExistsMail({
          displayName: user.displayName,
          signInUrl: `${settings.dashboardUrl}/login`,
          forgotPasswordUrl: `${settings.dashboardUrl}/forgot-password`,
        });
    }
  }

  /**
   * Mints a single-use setup link and stores only its hash. Minting voids every earlier unused link of
   * the user, so at most one link works at a time and a retried job never leaves two valid links behind.
   */
  private async mintLink(
    userId: string,
    purpose: 'RESET' | 'SIGNUP',
    ttlMs: number,
    settings: WorkerMailSettings,
    now: Date,
  ): Promise<string> {
    const token = generateToken();
    await this.store.createSetupToken({
      userId,
      tokenHash: hashToken(token),
      purpose,
      createdById: null,
      expiresAt: new Date(now.getTime() + ttlMs),
      now,
      // Only this link reaches the user through their inbox, so using it proves they control it.
      deliveredByEmail: true,
    });
    // Token in the fragment: never sent to servers, proxies or Referer headers (ADR-035).
    return `${settings.dashboardUrl}/setup-password#token=${token}`;
  }

  private async skipped(job: SendMailJob, reason: SkipReason): Promise<MailOutcome> {
    await this.store.audit({
      action: 'mail.skipped',
      // Only an existing user can be the audit target; other ids stay in the metadata.
      userId: job.purpose !== 'invitation' && reason !== 'user_not_found' ? job.userId : null,
      actor: 'system',
      requestId: job.requestId,
      metadata: { ...subjectOf(job), purpose: job.purpose, correlationId: job.correlationId, reason },
    });
    return { status: 'skipped', reason };
  }
}

/** The record a mail job is about, for audit metadata (ids only, never addresses). */
function subjectOf(job: SendMailJob): { userId: string } | { invitationId: string } {
  return job.purpose === 'invitation' ? { invitationId: job.invitationId } : { userId: job.userId };
}
