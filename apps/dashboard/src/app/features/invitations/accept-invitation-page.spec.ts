import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { type InvitationLookupResponse } from '@acra/shared-contracts';
import { authInterceptor } from '../../core/auth/auth.interceptor';
import { AcceptInvitationPage } from './accept-invitation-page';

const TOKEN = 'T'.repeat(43);
const LOOKUP: InvitationLookupResponse = {
  organizationName: 'Acme <b>Inc</b>',
  role: 'MEMBER',
  inviterName: 'Ines',
  email: 'new@example.com',
  expiresAt: '2026-12-03T09:00:00.000Z',
  next: 'create_account',
};

describe('AcceptInvitationPage', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [AcceptInvitationPage],
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    history.replaceState(null, '', '/');
  });

  async function open(lookup: InvitationLookupResponse | number, hash = `#token=${TOKEN}`) {
    history.replaceState(null, '', `/invitations/accept${hash}`);
    const fixture = TestBed.createComponent(AcceptInvitationPage);
    const element = fixture.nativeElement as HTMLElement;
    const settle = async (check: () => void) =>
      vi.waitFor(async () => {
        await fixture.whenStable();
        check();
      });
    if (hash) {
      const request = await vi.waitFor(() => http.expectOne('/api/v1/invitations/lookup'));
      expect(request.request.body).toEqual({ token: TOKEN }); // in the body, never in a URL
      if (typeof lookup === 'number') request.flush(null, { status: lookup, statusText: 'Error' });
      else request.flush(lookup);
    }
    await fixture.whenStable();
    return { element, settle };
  }

  it('removes the token from the address bar and lets a new address join', async () => {
    const { element, settle } = await open(LOOKUP);
    expect(window.location.hash).toBe('');
    await settle(() =>
      expect(element.querySelector('[data-testid="invite-summary"]')?.textContent).toContain(
        'Ines invited new@example.com to join as Member.',
      ),
    );
    expect(element.querySelector('h1')?.textContent).toContain('Join Acme <b>Inc</b>'); // text, not markup
    const fill = (selector: string, value: string) => {
      const input = element.querySelector<HTMLInputElement>(selector);
      if (!input) throw new Error(`${selector} missing`);
      input.value = value;
      input.dispatchEvent(new Event('input'));
    };
    fill('#displayName', ' Ivy ');
    fill('#password', 'correct horse battery');
    fill('#confirm', 'correct horse battery');
    element.querySelector<HTMLFormElement>('form')?.dispatchEvent(new Event('submit'));
    const accept = await vi.waitFor(() => http.expectOne('/api/v1/invitations/accept-new'));
    expect(accept.request.body).toEqual({ token: TOKEN, displayName: 'Ivy', password: 'correct horse battery' });
    accept.flush({ organizationId: 'org-1' });
    await settle(() =>
      expect(element.querySelector('[data-testid="invite-joined"]')?.textContent).toContain('new@example.com'),
    );
  });

  it('sends an existing account to sign in instead of offering a password form', async () => {
    const { element, settle } = await open({ ...LOOKUP, next: 'sign_in' });
    await settle(() => expect(element.querySelector('[data-testid="invite-sign-in"]')).not.toBeNull());
    expect(element.querySelector('input[type="password"]')).toBeNull();
    expect(element.querySelector('a.btn-primary')?.getAttribute('href')).toBe('/login?returnUrl=%2Finvitations');
  });

  it('explains invalid or used links', async () => {
    const used = await open(404);
    await used.settle(() =>
      expect(used.element.querySelector('[data-testid="invite-invalid"]')?.textContent).toContain('already used'),
    );
  });

  it('needs the link from the e-mail', async () => {
    const { element, settle } = await open(LOOKUP, '');
    await settle(() =>
      expect(element.querySelector('[data-testid="invite-invalid"]')?.textContent).toContain('needs the link'),
    );
  });
});
