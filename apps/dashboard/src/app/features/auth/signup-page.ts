import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { type SignupRequest } from '@acra/shared-contracts';
import { firstValueFrom } from 'rxjs';
import { API_BASE_URL } from '../../core/api/health-api';
import { Icon } from '../../shared/ui/icon';

/**
 * Self-service sign-up (ADR-041). No password here: it is chosen from the e-mailed link, which proves the
 * address. The confirmation is the same for every address, because so is the API's answer.
 */
@Component({
  selector: 'acr-signup-page',
  imports: [ReactiveFormsModule, RouterLink, Icon],
  template: `
    <main class="auth-page" id="main-content">
      <div class="auth-brand">
        <span class="brand-mark"><acr-icon name="logo" [size]="18" /></span>
        AI Code Review
      </div>
      <section class="card auth-card" aria-labelledby="signup-heading">
        <h1 id="signup-heading">Create your account</h1>

        @if (sentTo(); as address) {
          <div class="banner banner-ok" role="status" data-testid="signup-sent">
            <span>
              Check your inbox at <strong>{{ address }}</strong>. We sent a link to confirm the address and choose your
              password. It works once and expires in 24 hours.
            </span>
          </div>
          <p class="muted small">
            Already have an account with this address? Then the e-mail explains how to sign in instead.
          </p>
          <a class="btn btn-primary" routerLink="/login">Back to sign in</a>
        } @else {
          <p class="muted">
            Start reviewing merge and pull requests with AI. You choose a password after confirming your e-mail.
          </p>

          @if (error(); as message) {
            <p class="banner banner-error" role="alert" data-testid="signup-error">{{ message }}</p>
          }

          <form class="form" [formGroup]="form" (ngSubmit)="submit()" novalidate>
            <div class="field">
              <label for="displayName">Your name</label>
              <input
                id="displayName"
                type="text"
                formControlName="displayName"
                autocomplete="name"
                maxlength="200"
                required
                [attr.aria-invalid]="showErrors() && form.controls.displayName.invalid"
              />
            </div>
            <div class="field">
              <label for="email">Work e-mail</label>
              <input
                id="email"
                type="email"
                formControlName="email"
                autocomplete="email"
                required
                [attr.aria-invalid]="showErrors() && form.controls.email.invalid"
              />
            </div>
            @if (showErrors() && form.invalid) {
              <p class="field-error" role="alert">Enter your name and a valid e-mail address.</p>
            }
            <button type="submit" class="btn btn-primary" [disabled]="submitting()">
              {{ submitting() ? 'Sending…' : 'Create account' }}
            </button>
          </form>
          <p class="muted small">Already have an account? <a routerLink="/login">Sign in</a></p>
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
export class SignupPage {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = inject(API_BASE_URL);
  private readonly fb = inject(NonNullableFormBuilder);

  protected readonly form = this.fb.group({
    displayName: ['', [Validators.required, Validators.maxLength(200), Validators.pattern(/\S/)]],
    email: ['', [Validators.required, Validators.email, Validators.maxLength(320)]],
  });
  protected readonly submitting = signal(false);
  protected readonly showErrors = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly sentTo = signal<string | null>(null);

  protected async submit(): Promise<void> {
    this.showErrors.set(true);
    if (this.form.invalid || this.submitting()) return;
    this.submitting.set(true);
    this.error.set(null);
    const body: SignupRequest = {
      email: this.form.controls.email.value.trim(),
      displayName: this.form.controls.displayName.value.trim(),
    };
    try {
      await firstValueFrom(this.http.post(`${this.baseUrl}/v1/auth/signup`, body));
      this.sentTo.set(body.email);
    } catch (error) {
      this.error.set(signupErrorMessage(error));
    } finally {
      this.submitting.set(false);
    }
  }
}

function signupErrorMessage(error: unknown): string {
  if (error instanceof HttpErrorResponse) {
    if (error.status === 429) return 'Too many sign-ups from this network. Try again in an hour.';
    if (error.status === 404)
      return 'Sign-up is not open on this installation. Ask an organization admin for an invitation.';
  }
  return 'The request could not be sent. Check your connection and try again.';
}
