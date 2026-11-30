import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, type OnInit, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { type InvitationLookupResponse } from '@acra/shared-contracts';
import { errorMessage } from '../../core/api/api-error';
import { DashboardApi } from '../../core/api/dashboard-api';
import { ROLE_LABELS } from '../../core/auth/roles';
import { readFragmentToken } from '../auth/fragment-token';
import { PASSWORD_MIN_LENGTH, passwordsMatch } from '../auth/password-match';
import { Icon } from '../../shared/ui/icon';

type View =
  | { readonly kind: 'loading' }
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'ready'; readonly invitation: InvitationLookupResponse }
  | { readonly kind: 'joined'; readonly invitation: InvitationLookupResponse };

/**
 * Opens an invitation link (ADR-042). An address without an account chooses a name and password here and
 * joins; an address with an account is sent to sign in and accepts from its invitations list. The token
 * comes from the URL fragment and is removed from the address bar at once.
 */
@Component({
  selector: 'acr-accept-invitation-page',
  imports: [ReactiveFormsModule, RouterLink, Icon],
  template: `
    <main class="auth-page" id="main-content">
      <div class="auth-brand">
        <span class="brand-mark"><acr-icon name="logo" [size]="18" /></span>
        AI Code Review
      </div>
      <section class="card auth-card" aria-labelledby="invite-heading" aria-live="polite">
        @switch (view().kind) {
          @case ('loading') {
            <h1 id="invite-heading">Invitation</h1>
            <p class="muted" data-testid="invite-loading">Checking your invitation…</p>
          }
          @case ('invalid') {
            <h1 id="invite-heading">Invitation</h1>
            <p class="banner banner-error" role="alert" data-testid="invite-invalid">{{ invalidMessage() }}</p>
            <p class="muted small">Ask the person who invited you to send a new invitation.</p>
            <a class="btn btn-primary" routerLink="/login">Go to sign in</a>
          }
          @case ('joined') {
            <h1 id="invite-heading">You joined {{ invitation()?.organizationName }}</h1>
            <p class="banner banner-ok" role="status" data-testid="invite-joined">
              Your account is ready. Sign in with {{ invitation()?.email }} and your new password.
            </p>
            <a class="btn btn-primary" routerLink="/login">Sign in</a>
          }
          @case ('ready') {
            @if (invitation(); as i) {
              <h1 id="invite-heading">Join {{ i.organizationName }}</h1>
              <p class="muted" data-testid="invite-summary">
                {{ i.inviterName }} invited <strong>{{ i.email }}</strong> to join as {{ roleLabels[i.role] }}.
              </p>
              @if (i.next === 'sign_in') {
                <p class="banner banner-info" data-testid="invite-sign-in">
                  This address already has an account. Sign in to accept or decline the invitation.
                </p>
                <a class="btn btn-primary" routerLink="/login" [queryParams]="{ returnUrl: '/invitations' }">
                  Sign in to continue
                </a>
              } @else {
                @if (error(); as message) {
                  <p class="banner banner-error" role="alert" data-testid="invite-error">{{ message }}</p>
                }
                <form class="form" [formGroup]="form" (ngSubmit)="join()" novalidate>
                  <div class="field">
                    <label for="displayName">Your name</label>
                    <input id="displayName" type="text" formControlName="displayName" autocomplete="name" />
                  </div>
                  <div class="field">
                    <label for="password">Choose a password</label>
                    <input id="password" type="password" formControlName="password" autocomplete="new-password" />
                    <span class="hint">At least {{ minLength }} characters. A passphrase is easiest to remember.</span>
                  </div>
                  <div class="field">
                    <label for="confirm">Repeat the password</label>
                    <input id="confirm" type="password" formControlName="confirm" autocomplete="new-password" />
                  </div>
                  @if (showErrors() && form.invalid) {
                    <p class="field-error" role="alert">
                      Enter your name and a password of at least {{ minLength }} characters, twice.
                    </p>
                  }
                  <button type="submit" class="btn btn-primary" [disabled]="submitting()">
                    {{ submitting() ? 'Joining…' : 'Accept and create account' }}
                  </button>
                </form>
              }
            }
          }
        }
      </section>
    </main>
  `,
  styles: `
    .field-error {
      margin: 0;
    }
    .btn-primary:not([type='submit']) {
      width: 100%;
      margin-top: 0.5rem;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AcceptInvitationPage implements OnInit {
  private readonly api = inject(DashboardApi);
  private readonly fb = inject(NonNullableFormBuilder);

  protected readonly roleLabels = ROLE_LABELS;
  protected readonly minLength = PASSWORD_MIN_LENGTH;
  private readonly token = readFragmentToken();
  protected readonly view = signal<View>({ kind: 'loading' });
  protected readonly submitting = signal(false);
  protected readonly showErrors = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly form = this.fb.group(
    {
      displayName: ['', [Validators.required, Validators.maxLength(200), Validators.pattern(/\S/)]],
      password: ['', [Validators.required, Validators.minLength(PASSWORD_MIN_LENGTH), Validators.maxLength(200)]],
      confirm: ['', Validators.required],
    },
    { validators: passwordsMatch },
  );

  protected invitation(): InvitationLookupResponse | null {
    const v = this.view();
    return v.kind === 'ready' || v.kind === 'joined' ? v.invitation : null;
  }

  protected invalidMessage(): string {
    const v = this.view();
    return v.kind === 'invalid' ? v.message : '';
  }

  async ngOnInit(): Promise<void> {
    if (!this.token) {
      this.view.set({ kind: 'invalid', message: 'This page needs the link from your invitation e-mail.' });
      return;
    }
    try {
      this.view.set({ kind: 'ready', invitation: await this.api.lookupInvitation(this.token) });
    } catch (error) {
      this.view.set({ kind: 'invalid', message: invalidLinkMessage(error) });
    }
  }

  protected async join(): Promise<void> {
    this.showErrors.set(true);
    const current = this.view();
    if (this.form.invalid || !this.token || current.kind !== 'ready' || this.submitting()) return;
    this.submitting.set(true);
    this.error.set(null);
    try {
      await this.api.acceptInvitationWithNewAccount({
        token: this.token,
        displayName: this.form.controls.displayName.value.trim(),
        password: this.form.controls.password.value,
      });
      this.view.set({ kind: 'joined', invitation: current.invitation });
    } catch (error) {
      if (error instanceof HttpErrorResponse && error.status === 409) {
        // The address got an account meanwhile: accept after signing in instead.
        this.view.set({ kind: 'ready', invitation: { ...current.invitation, next: 'sign_in' } });
      } else if (error instanceof HttpErrorResponse && error.status === 404) {
        this.view.set({ kind: 'invalid', message: invalidLinkMessage(error) });
      } else {
        this.error.set(errorMessage(error));
      }
    } finally {
      this.submitting.set(false);
    }
  }
}

function invalidLinkMessage(error: unknown): string {
  if (error instanceof HttpErrorResponse && error.status === 429) return 'Too many attempts. Try again later.';
  return 'This invitation link is invalid, expired or already used.';
}
