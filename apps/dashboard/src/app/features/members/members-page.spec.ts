import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { type Invitation, type InvitationSentResponse, type Member } from '@acra/shared-contracts';
import { ORG_ID, signIn } from '../../../testing/session';
import { authInterceptor } from '../../core/auth/auth.interceptor';
import { MembersPage } from './members-page';

const OWNER: Member = {
  id: 'm1',
  userId: 'u1',
  email: 'owner@example.com',
  displayName: 'Owner',
  role: 'OWNER',
  hasPassword: true,
  lastLoginAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
};
const INVITATION: Invitation = {
  id: 'i1',
  email: 'new@example.com',
  role: 'MEMBER',
  inviterName: 'Owner',
  createdAt: '2026-11-30T09:00:00.000Z',
  expiresAt: '2026-12-03T09:00:00.000Z',
};

describe('MembersPage (invitations, ADR-042)', () => {
  let http: HttpTestingController;
  const base = `/api/v1/organizations/${ORG_ID}`;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [MembersPage],
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  async function render(role: 'OWNER' | 'MEMBER' = 'OWNER') {
    await signIn(role);
    const fixture = TestBed.createComponent(MembersPage);
    fixture.componentRef.setInput('orgId', ORG_ID);
    const element = fixture.nativeElement as HTMLElement;
    const settle = async (check: () => void) =>
      vi.waitFor(async () => {
        await fixture.whenStable();
        check();
      });
    await vi.waitFor(() => http.expectOne(`${base}/members`)).then((r) => r.flush([OWNER]));
    return { element, settle };
  }

  async function invite(element: HTMLElement, email: string) {
    const input = element.querySelector<HTMLInputElement>('#email');
    if (!input) throw new Error('invite form missing');
    input.value = email;
    input.dispatchEvent(new Event('input'));
    element.querySelector<HTMLFormElement>('form')?.dispatchEvent(new Event('submit'));
    return vi.waitFor(() => http.expectOne(`${base}/invitations`, 'POST invitation'));
  }

  it('lists pending invitations and shows a one-time link when mail is off', async () => {
    const { element, settle } = await render();
    (await vi.waitFor(() => http.expectOne({ method: 'GET', url: `${base}/invitations` }))).flush([]);
    await settle(() => expect(element.querySelector('[data-testid="no-invitations"]')).not.toBeNull());

    const request = await invite(element, ' new@example.com ');
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({ email: 'new@example.com', role: 'MEMBER' });
    const sent: InvitationSentResponse = {
      invitation: INVITATION,
      emailed: false,
      link: { inviteUrl: 'https://app.example.com/invitations/accept#token=abc', expiresAt: INVITATION.expiresAt },
    };
    request.flush(sent);
    await settle(() => {
      expect(element.querySelector('[data-testid="shown-link"]')?.textContent).toContain(
        'https://app.example.com/invitations/accept#token=abc',
      );
      expect(element.querySelectorAll('[data-testid="invitation-row"]')).toHaveLength(1);
    });
  });

  it('says the invitation was e-mailed when mail is on, and shows no link', async () => {
    const { element, settle } = await render();
    (await vi.waitFor(() => http.expectOne({ method: 'GET', url: `${base}/invitations` }))).flush([]);
    (await invite(element, 'new@example.com')).flush({ invitation: INVITATION, emailed: true, link: null });
    await settle(() =>
      expect(element.querySelector('[data-testid="feedback"]')?.textContent).toContain(
        'Invitation e-mailed to new@example.com.',
      ),
    );
    expect(element.querySelector('[data-testid="shown-link"]')).toBeNull();
  });

  it('does not load or offer invitations to members without the ADMIN role', async () => {
    const { element } = await render('MEMBER');
    http.expectNone(`${base}/invitations`);
    expect(element.querySelector('#email')).toBeNull();
  });
});
