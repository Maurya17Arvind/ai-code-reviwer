import { DatePipe } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { type MyInvitation, MyInvitationSchema } from '@acra/shared-contracts';
import * as z from 'zod/mini';
import { errorMessage } from '../../core/api/api-error';
import { DashboardApi } from '../../core/api/dashboard-api';
import { ROLE_DESCRIPTIONS, ROLE_LABELS } from '../../core/auth/roles';
import { SessionStore } from '../../core/auth/session.store';
import { AsyncState } from '../../shared/ui/async-state';

/** Invitations addressed to the signed-in account: accept to join, or decline (ADR-042). */
@Component({
  selector: 'acr-my-invitations-page',
  imports: [AsyncState, DatePipe],
  template: `
    <div class="page-header">
      <div>
        <h1>Invitations</h1>
        <p class="muted">Organizations that invited {{ email() }}. You join only if you accept.</p>
      </div>
    </div>

    @if (feedback(); as f) {
      <p class="banner" [class.banner-ok]="f.ok" [class.banner-error]="!f.ok" role="status" data-testid="feedback">
        {{ f.text }}
      </p>
    }

    <acr-async-state
      [loading]="invitations.isLoading()"
      [error]="loadError()"
      [hasData]="invitations.hasValue()"
      [empty]="(invitations.value() ?? []).length === 0"
      emptyText="No pending invitations."
      (retry)="invitations.reload()"
    >
      <div class="grid">
        @for (i of invitations.value() ?? []; track i.id) {
          <section class="card stack" [attr.aria-labelledby]="'inv-' + i.id" data-testid="invitation">
            <h2 [id]="'inv-' + i.id">{{ i.organizationName }}</h2>
            <p>
              {{ i.inviterName }} invited you as <strong>{{ roleLabels[i.role] }}</strong><span class="muted"
                >: {{ roleDescriptions[i.role] }}.</span
              >
            </p>
            <p class="muted small">Expires {{ i.expiresAt | date: 'medium' }}</p>
            <div class="row">
              <button type="button" class="btn btn-primary" (click)="accept(i)" [disabled]="busyId() === i.id">
                Accept and join
              </button>
              <button type="button" class="btn" (click)="decline(i)" [disabled]="busyId() === i.id">Decline</button>
            </div>
          </section>
        }
      </div>
    </acr-async-state>
  `,
  styles: `
    h2 {
      margin: 0;
    }
    p {
      margin: 0;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MyInvitationsPage {
  private readonly api = inject(DashboardApi);
  private readonly session = inject(SessionStore);
  private readonly router = inject(Router);

  protected readonly roleLabels = ROLE_LABELS;
  protected readonly roleDescriptions = ROLE_DESCRIPTIONS;
  protected readonly email = computed(() => this.session.user()?.email ?? '');
  protected readonly invitations = httpResource(() => this.api.myInvitationsUrl, {
    parse: (v) => z.array(MyInvitationSchema).parse(v),
  });
  protected readonly loadError = computed(() =>
    this.invitations.error() ? errorMessage(this.invitations.error()) : null,
  );
  protected readonly busyId = signal<string | null>(null);
  protected readonly feedback = signal<{ ok: boolean; text: string } | null>(null);

  protected async accept(invitation: MyInvitation): Promise<void> {
    await this.run(invitation, async () => {
      const { organizationId } = await this.api.acceptInvitation(invitation.id);
      await this.session.refresh(); // the new membership appears in the organization switcher
      await this.router.navigate(['/o', organizationId]);
    });
  }

  protected async decline(invitation: MyInvitation): Promise<void> {
    if (!confirm(`Decline the invitation to ${invitation.organizationName}?`)) return;
    await this.run(invitation, async () => {
      await this.api.declineInvitation(invitation.id);
      this.invitations.update((list) => list?.filter((i) => i.id !== invitation.id));
      await this.session.refresh();
      this.feedback.set({ ok: true, text: `You declined the invitation to ${invitation.organizationName}.` });
    });
  }

  private async run(invitation: MyInvitation, action: () => Promise<void>): Promise<void> {
    this.busyId.set(invitation.id);
    this.feedback.set(null);
    try {
      await action();
    } catch (error) {
      this.feedback.set({ ok: false, text: errorMessage(error) });
      this.invitations.reload();
    } finally {
      this.busyId.set(null);
    }
  }
}
