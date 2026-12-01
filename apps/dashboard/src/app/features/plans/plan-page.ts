import { DatePipe } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { type PlanLimit, PlanResponseSchema } from '@acra/shared-contracts';
import { errorMessage } from '../../core/api/api-error';
import { DashboardApi } from '../../core/api/dashboard-api';
import { AsyncState } from '../../shared/ui/async-state';

const LABELS: Readonly<Record<PlanLimit['name'], { title: string; hint: string }>> = {
  repositories: { title: 'Active repositories', hint: 'Repositories over the limit stay inactive.' },
  members: { title: 'Members', hint: 'Includes pending invitations.' },
  reviews: { title: 'Reviews this period', hint: 'Skipped reviews do not count.' },
  aiSpend: { title: 'AI budget this period', hint: 'Estimated from token counts and model prices.' },
};

/** Formats a limit's numbers; AI spend is stored in micro-dollars. */
export function formatAmount(name: PlanLimit['name'], value: number): string {
  if (name === 'aiSpend') return `US$ ${(value / 1_000_000).toFixed(2)}`;
  return new Intl.NumberFormat('en-US').format(value);
}

/** The organization's plan and its usage against every limit (ADR-043). */
@Component({
  selector: 'acr-plan-page',
  imports: [AsyncState, DatePipe],
  template: `
    <div class="page-header">
      <div>
        <h1>Plan and limits</h1>
        <p class="muted">What this organization's plan includes and how much of it is used.</p>
      </div>
    </div>

    <acr-async-state
      [loading]="plan.isLoading()"
      [error]="loadError()"
      [hasData]="plan.hasValue()"
      (retry)="plan.reload()"
    >
      @if (plan.value(); as p) {
        <section class="card summary" aria-labelledby="plan-name" data-testid="plan-summary">
          <div>
            <p class="muted small">Current plan</p>
            <h2 id="plan-name">{{ p.planName }}</h2>
          </div>
          @if (p.enforced) {
            <dl class="details">
              <dt>Period</dt>
              <dd>
                {{ p.period.start | date: 'mediumDate' : 'UTC' }} –
                {{ endOfPeriod(p.period.end) | date: 'mediumDate' : 'UTC' }}
              </dd>
              <dt>Fix proposals</dt>
              <dd>{{ p.fixProposals ? 'Included' : 'Not included' }}</dd>
              @if (p.status && p.status !== 'ACTIVE') {
                <dt>Status</dt>
                <dd>{{ statusLabel(p.status) }}</dd>
              }
            </dl>
          }
        </section>

        @if (!p.enforced) {
          <p class="banner banner-info" data-testid="plan-unlimited">
            This installation does not enforce plans: every organization can use it without limits.
          </p>
        } @else if (attention().length > 0) {
          <p class="banner" [class.banner-error]="anyReached()" [class.banner-warning]="!anyReached()" role="status">
            {{
              anyReached()
                ? 'A limit is reached. New work of that kind is refused until the next period or a plan change.'
                : 'You are close to a limit of your plan.'
            }}
            To change the plan, contact your platform operator.
          </p>
        }

        <div class="grid limits">
          @for (l of p.limits; track l.name) {
            <section class="card limit" [attr.data-state]="l.state" [attr.data-testid]="'limit-' + l.name">
              <h3>{{ labels[l.name].title }}</h3>
              <p class="amount">
                <strong>{{ format(l.name, l.used) }}</strong>
                @if (l.limit !== null) {
                  <span class="muted"> of {{ format(l.name, l.limit) }}</span>
                } @else {
                  <span class="muted"> · unlimited</span>
                }
              </p>
              @if (l.limit !== null) {
                <div
                  class="bar"
                  role="progressbar"
                  [attr.aria-label]="labels[l.name].title"
                  aria-valuemin="0"
                  [attr.aria-valuemax]="l.limit"
                  [attr.aria-valuenow]="l.used"
                  [attr.aria-valuetext]="format(l.name, l.used) + ' of ' + format(l.name, l.limit)"
                >
                  <span [style.width.%]="(l.fraction ?? 0) * 100"></span>
                </div>
                @if (l.state === 'reached') {
                  <p class="state reached">Limit reached</p>
                } @else if (l.state === 'warning') {
                  <p class="state warning">Over 80 % used</p>
                }
              }
              <p class="muted small">{{ labels[l.name].hint }}</p>
            </section>
          }
        </div>
      }
    </acr-async-state>
  `,
  styles: `
    .summary {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 1rem 2rem;
      margin-bottom: 1rem;
    }
    .summary h2 {
      margin: 0;
      font-size: 1.5rem;
    }
    .summary p {
      margin: 0;
    }
    .limits {
      grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr));
    }
    .limit h3 {
      margin: 0 0 0.5rem;
      font-size: 0.875rem;
      color: var(--color-text-muted);
    }
    .amount {
      margin: 0 0 0.75rem;
      font-size: 1.125rem;
      font-variant-numeric: tabular-nums;
    }
    .bar {
      height: 0.5rem;
      border-radius: 999px;
      background: var(--color-surface-2);
      overflow: hidden;
    }
    .bar span {
      display: block;
      height: 100%;
      border-radius: inherit;
      background: var(--color-chart);
    }
    [data-state='warning'] .bar span {
      background: var(--color-warning);
    }
    [data-state='reached'] .bar span {
      background: var(--color-danger);
    }
    .state {
      margin: 0.5rem 0 0;
      font-size: 0.8125rem;
      font-weight: 600;
    }
    .state.warning {
      color: var(--color-warning);
    }
    .state.reached {
      color: var(--color-danger);
    }
    .limit .small {
      margin: 0.5rem 0 0;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PlanPage {
  private readonly api = inject(DashboardApi);
  readonly orgId = input.required<string>();

  protected readonly labels = LABELS;
  protected readonly plan = httpResource(() => this.api.orgUrl(this.orgId(), '/plan'), {
    parse: (v) => PlanResponseSchema.parse(v),
  });
  protected readonly loadError = computed(() => (this.plan.error() ? errorMessage(this.plan.error()) : null));
  protected readonly attention = computed(() => (this.plan.value()?.limits ?? []).filter((l) => l.state !== 'ok'));
  protected readonly anyReached = computed(() => this.attention().some((l) => l.state === 'reached'));

  protected format(name: PlanLimit['name'], value: number): string {
    return formatAmount(name, value);
  }

  /** The period end is exclusive; show the last day it covers. */
  protected endOfPeriod(end: string): Date {
    return new Date(new Date(end).getTime() - 1);
  }

  protected statusLabel(status: string): string {
    return { TRIALING: 'Trial', PAST_DUE: 'Payment overdue', CANCELED: 'Canceled', ACTIVE: 'Active' }[status] ?? status;
  }
}
