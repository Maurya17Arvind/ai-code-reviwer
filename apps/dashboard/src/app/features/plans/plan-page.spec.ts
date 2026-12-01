import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { type PlanResponse } from '@acra/shared-contracts';
import { ORG_ID } from '../../../testing/session';
import { authInterceptor } from '../../core/auth/auth.interceptor';
import { formatAmount, PlanPage } from './plan-page';

const FREE: PlanResponse = {
  planId: 'free',
  planName: 'Free',
  enforced: true,
  status: null,
  source: null,
  period: { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' },
  fixProposals: false,
  limits: [
    { name: 'repositories', used: 2, limit: 2, fraction: 1, state: 'reached' },
    { name: 'members', used: 1, limit: 3, fraction: 1 / 3, state: 'ok' },
    { name: 'reviews', used: 41, limit: 50, fraction: 0.82, state: 'warning' },
    { name: 'aiSpend', used: 1_234_567, limit: 5_000_000, fraction: 0.25, state: 'ok' },
  ],
};

describe('PlanPage', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [PlanPage],
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  async function render(plan: PlanResponse) {
    const fixture = TestBed.createComponent(PlanPage);
    fixture.componentRef.setInput('orgId', ORG_ID);
    (await vi.waitFor(() => http.expectOne(`/api/v1/organizations/${ORG_ID}/plan`))).flush(plan);
    const element = fixture.nativeElement as HTMLElement;
    await vi.waitFor(async () => {
      await fixture.whenStable();
      expect(element.querySelector('[data-testid="plan-summary"]')).not.toBeNull();
    });
    return element;
  }

  it('shows each limit with its state, an accessible bar and money in dollars', async () => {
    const element = await render(FREE);
    expect(element.querySelector('#plan-name')?.textContent).toBe('Free');
    expect(element.textContent).toContain('Not included'); // fix proposals
    const repositories = element.querySelector('[data-testid="limit-repositories"]');
    expect(repositories?.getAttribute('data-state')).toBe('reached');
    expect(repositories?.textContent).toContain('Limit reached');
    expect(element.querySelector('[data-testid="limit-reviews"]')?.textContent).toContain('Over 80 % used');
    const budget = element.querySelector('[data-testid="limit-aiSpend"] [role="progressbar"]');
    expect(budget?.getAttribute('aria-valuetext')).toBe('US$ 1.23 of US$ 5.00');
    expect(element.textContent).toContain('A limit is reached.');
    expect(element.textContent).toContain('Dec 1, 2026 – Dec 31, 2026');
  });

  it('explains unlimited use when the installation does not enforce plans', async () => {
    const element = await render({
      ...FREE,
      planId: 'unlimited',
      planName: 'Unlimited',
      enforced: false,
      fixProposals: true,
      limits: FREE.limits.map((l) => ({ ...l, limit: null, fraction: null, state: 'ok' as const })),
    });
    expect(element.querySelector('[data-testid="plan-unlimited"]')).not.toBeNull();
    expect(element.querySelectorAll('[role="progressbar"]')).toHaveLength(0);
    expect(element.textContent).toContain('unlimited');
  });

  it('formats amounts', () => {
    expect(formatAmount('aiSpend', 5_000_000)).toBe('US$ 5.00');
    expect(formatAmount('reviews', 10_000)).toBe('10,000');
  });
});
