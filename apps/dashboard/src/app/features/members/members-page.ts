import { DatePipe } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import {
  type Invitation,
  InvitationSchema,
  type InvitationSentResponse,
  type Member,
  MemberSchema,
} from '@acra/shared-contracts';
import { type OrganizationRole, OrganizationRoleSchema } from '@acra/shared-types';
import * as z from 'zod/mini';
import { errorMessage } from '../../core/api/api-error';
import { DashboardApi } from '../../core/api/dashboard-api';
import { hasRole, ROLE_DESCRIPTIONS, ROLE_LABELS } from '../../core/auth/roles';
import { SessionStore } from '../../core/auth/session.store';
import { AsyncState } from '../../shared/ui/async-state';

/** A one-time link to show the admin (an invitation without mail, or a legacy setup link). */
interface ShownLink {
  readonly email: string;
  readonly url: string;
  readonly expiresAt: string;
  readonly kind: 'invitation' | 'setup';
}

/**
 * Team management (ADR-042): invite people (they join when they accept), manage pending invitations,
 * change roles and remove members.
 */
@Component({
  selector: 'acr-members-page',
  imports: [AsyncState, DatePipe, ReactiveFormsModule],
  template: `
    <div class="page-header">
      <div>
        <h1>Members</h1>
        <p class="muted">
          Roles:
          @for (r of roles; track r) {
            <span
              ><strong>{{ roleLabels[r] }}</strong
              >: {{ roleDescriptions[r] }}.
            </span>
          }
        </p>
      </div>
    </div>

    @if (feedback(); as f) {
      <p class="banner" [class.banner-ok]="f.ok" [class.banner-error]="!f.ok" role="status" data-testid="feedback">
        {{ f.text }}
      </p>
    }
    @if (shown(); as l) {
      <div class="banner banner-info" role="status" data-testid="shown-link">
        <div>
          <p>
            <strong>Share this single-use link with {{ l.email }}.</strong> It expires
            {{ l.expiresAt | date: 'medium' }} and is shown only now.
          </p>
          <code class="setup-url">{{ l.url }}</code>
        </div>
        <button type="button" class="btn btn-small" (click)="copy(l.url)">Copy link</button>
      </div>
    }

    <acr-async-state
      [loading]="members.isLoading()"
      [error]="loadError()"
      [hasData]="members.hasValue()"
      (retry)="members.reload()"
    >
      <div class="table-wrap">
        <table class="table">
          <caption class="visually-hidden">
            Members
          </caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Role</th>
              <th scope="col">Last sign-in</th>
              @if (canManage()) {
                <th scope="col"><span class="visually-hidden">Actions</span></th>
              }
            </tr>
          </thead>
          <tbody>
            @for (m of members.value() ?? []; track m.id) {
              <tr>
                <td>
                  {{ m.displayName }}
                  <div class="muted small">{{ m.email }}</div>
                </td>
                <td>
                  @if (canEdit(m)) {
                    <label class="visually-hidden" [for]="'role-' + m.id">Role of {{ m.displayName }}</label>
                    <select
                      [id]="'role-' + m.id"
                      [value]="m.role"
                      (change)="changeRole(m, $event)"
                      [disabled]="busyId() === m.id"
                    >
                      @for (r of assignableRoles(); track r) {
                        <option [value]="r">{{ roleLabels[r] }}</option>
                      }
                    </select>
                  } @else {
                    {{ roleLabels[m.role] }}
                    @if (m.email === me()?.email) {
                      <span class="muted small">(you)</span>
                    }
                  }
                </td>
                <td>
                  @if (!m.hasPassword) {
                    Password not set yet
                  } @else if (m.lastLoginAt) {
                    {{ m.lastLoginAt | date: 'short' }}
                  } @else {
                    Never
                  }
                </td>
                @if (canManage()) {
                  <td class="row">
                    @if (canEdit(m)) {
                      @if (!m.hasPassword) {
                        <button type="button" class="btn btn-small" (click)="newLink(m)" [disabled]="busyId() === m.id">
                          New setup link
                        </button>
                      }
                      <button
                        type="button"
                        class="btn btn-small btn-danger"
                        (click)="remove(m)"
                        [disabled]="busyId() === m.id"
                      >
                        Remove
                      </button>
                    }
                  </td>
                }
              </tr>
            }
          </tbody>
        </table>
      </div>
    </acr-async-state>

    @if (canManage()) {
      <h2 id="pending-heading">Pending invitations</h2>
      @if (invitations.value(); as pending) {
        @if (pending.length === 0) {
          <p class="muted" data-testid="no-invitations">No pending invitations.</p>
        } @else {
          <div class="table-wrap">
            <table class="table" aria-labelledby="pending-heading">
              <thead>
                <tr>
                  <th scope="col">E-mail</th>
                  <th scope="col">Role</th>
                  <th scope="col">Invited by</th>
                  <th scope="col">Expires</th>
                  <th scope="col"><span class="visually-hidden">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                @for (i of pending; track i.id) {
                  <tr data-testid="invitation-row">
                    <td>{{ i.email }}</td>
                    <td>{{ roleLabels[i.role] }}</td>
                    <td>{{ i.inviterName }}</td>
                    <td>{{ i.expiresAt | date: 'short' }}</td>
                    <td class="row">
                      @if (i.role !== 'OWNER' || myRole() === 'OWNER') {
                        <button type="button" class="btn btn-small" (click)="resend(i)" [disabled]="busyId() === i.id">
                          Resend
                        </button>
                        <button
                          type="button"
                          class="btn btn-small btn-danger"
                          (click)="revoke(i)"
                          [disabled]="busyId() === i.id"
                        >
                          Revoke
                        </button>
                      }
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      } @else if (invitations.error()) {
        <p class="banner banner-error" role="alert">{{ errorText(invitations.error()) }}</p>
      }

      <h2 id="invite-heading">Invite someone</h2>
      <form class="form card" [formGroup]="form" (ngSubmit)="invite()" aria-labelledby="invite-heading" novalidate>
        <p class="muted small">
          They join when they accept. People without an account choose their name and password; people with an account
          accept after signing in.
        </p>
        <div class="field">
          <label for="email">E-mail</label>
          <input id="email" type="email" formControlName="email" autocomplete="off" />
        </div>
        <div class="field">
          <label for="role">Role</label>
          <select id="role" formControlName="role">
            @for (r of assignableRoles(); track r) {
              <option [value]="r">{{ roleLabels[r] }}: {{ roleDescriptions[r] }}</option>
            }
          </select>
        </div>
        @if (showErrors() && form.invalid) {
          <p class="field-error" role="alert">Enter a valid e-mail address.</p>
        }
        <button type="submit" class="btn btn-primary" [disabled]="inviting()">Send invitation</button>
      </form>
    }
  `,
  styles: `
    .setup-url {
      display: block;
      overflow-wrap: anywhere;
      user-select: all;
    }
    .banner p {
      margin: 0 0 0.25rem;
    }
    form .muted {
      margin: 0;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MembersPage {
  private readonly api = inject(DashboardApi);
  private readonly session = inject(SessionStore);
  private readonly fb = inject(NonNullableFormBuilder);
  readonly orgId = input.required<string>();

  protected readonly roles = OrganizationRoleSchema.options;
  protected readonly roleLabels = ROLE_LABELS;
  protected readonly roleDescriptions = ROLE_DESCRIPTIONS;
  protected readonly me = this.session.user;
  protected readonly members = httpResource(() => this.api.orgUrl(this.orgId(), '/members'), {
    parse: (v) => z.array(MemberSchema).parse(v),
  });
  protected readonly myRole = computed(() => this.session.membership(this.orgId())?.role ?? null);
  protected readonly canManage = computed(() => hasRole(this.myRole(), 'ADMIN'));
  /** Only admins see invitations; for others no request is made. */
  protected readonly invitations = httpResource(
    () => (this.canManage() ? this.api.orgUrl(this.orgId(), '/invitations') : undefined),
    { parse: (v) => z.array(InvitationSchema).parse(v) },
  );
  protected readonly loadError = computed(() => (this.members.error() ? errorMessage(this.members.error()) : null));
  /** Only owners grant the owner role. */
  protected readonly assignableRoles = computed(() =>
    this.roles.filter((r) => r !== 'OWNER' || this.myRole() === 'OWNER'),
  );
  protected readonly form = this.fb.group({
    email: ['', [Validators.required, Validators.email, Validators.maxLength(320)]],
    role: this.fb.control<OrganizationRole>('MEMBER'),
  });
  protected readonly busyId = signal<string | null>(null);
  protected readonly inviting = signal(false);
  protected readonly showErrors = signal(false);
  protected readonly feedback = signal<{ ok: boolean; text: string } | null>(null);
  protected readonly shown = signal<ShownLink | null>(null);

  protected canEdit(member: Member): boolean {
    if (!this.canManage() || member.email === this.me()?.email) return false;
    return member.role !== 'OWNER' || this.myRole() === 'OWNER';
  }

  protected errorText(error: unknown): string {
    return errorMessage(error);
  }

  protected async invite(): Promise<void> {
    this.showErrors.set(true);
    if (this.form.invalid || this.inviting()) return;
    this.inviting.set(true);
    this.feedback.set(null);
    this.shown.set(null);
    try {
      const { email, role } = this.form.getRawValue();
      const sent = await this.api.invite(this.orgId(), { email: email.trim(), role });
      this.form.reset({ email: '', role: 'MEMBER' });
      this.showErrors.set(false);
      this.announce(sent, 'invited');
    } catch (error) {
      this.feedback.set({ ok: false, text: errorMessage(error) });
    } finally {
      this.inviting.set(false);
    }
  }

  protected async resend(invitation: Invitation): Promise<void> {
    await this.run(invitation.id, async () => {
      this.announce(await this.api.resendInvitation(this.orgId(), invitation.id), 'resent');
      return null;
    });
  }

  protected async revoke(invitation: Invitation): Promise<void> {
    if (!confirm(`Revoke the invitation for ${invitation.email}? Its link stops working.`)) return;
    await this.run(invitation.id, async () => {
      await this.api.revokeInvitation(this.orgId(), invitation.id);
      this.invitations.update((list) => list?.filter((i) => i.id !== invitation.id));
      return `The invitation for ${invitation.email} was revoked.`;
    });
  }

  protected async changeRole(member: Member, event: Event): Promise<void> {
    const select = event.target as HTMLSelectElement;
    const role = select.value as OrganizationRole;
    await this.run(
      member.id,
      async () => {
        const updated = await this.api.updateMemberRole(this.orgId(), member.id, role);
        this.members.update((list) => list?.map((m) => (m.id === updated.id ? updated : m)));
        return `${member.displayName} is now ${ROLE_LABELS[role]}.`;
      },
      () => (select.value = member.role),
    );
  }

  protected async remove(member: Member): Promise<void> {
    if (!confirm(`Remove ${member.displayName} from this organization?`)) return;
    await this.run(member.id, async () => {
      await this.api.removeMember(this.orgId(), member.id);
      this.members.update((list) => list?.filter((m) => m.id !== member.id));
      return `${member.displayName} was removed.`;
    });
  }

  /** Legacy: members created before invitations who never set a password (ADR-035). */
  protected async newLink(member: Member): Promise<void> {
    await this.run(member.id, async () => {
      const link = await this.api.issueSetupLink(this.orgId(), member.id);
      this.shown.set({ email: member.email, url: link.setupUrl, expiresAt: link.expiresAt, kind: 'setup' });
      return null;
    });
  }

  protected copy(text: string): void {
    void navigator.clipboard?.writeText(text);
  }

  private announce(sent: InvitationSentResponse, verb: 'invited' | 'resent'): void {
    this.invitations.update((list) => [sent.invitation, ...(list ?? []).filter((i) => i.id !== sent.invitation.id)]);
    if (sent.link) {
      this.shown.set({
        email: sent.invitation.email,
        url: sent.link.inviteUrl,
        expiresAt: sent.link.expiresAt,
        kind: 'invitation',
      });
    } else {
      this.feedback.set({
        ok: true,
        text:
          verb === 'invited'
            ? `Invitation e-mailed to ${sent.invitation.email}.`
            : `Invitation e-mailed again to ${sent.invitation.email}. The earlier link no longer works.`,
      });
    }
  }

  private async run(id: string, action: () => Promise<string | null>, onError?: () => void): Promise<void> {
    this.busyId.set(id);
    this.feedback.set(null);
    try {
      const text = await action();
      if (text) this.feedback.set({ ok: true, text });
    } catch (error) {
      onError?.();
      this.feedback.set({ ok: false, text: errorMessage(error) });
    } finally {
      this.busyId.set(null);
    }
  }
}
