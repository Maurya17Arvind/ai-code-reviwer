import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { authInterceptor } from '../../core/auth/auth.interceptor';
import { SignupPage } from './signup-page';

describe('SignupPage', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [SignupPage],
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  async function render() {
    const fixture = TestBed.createComponent(SignupPage);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const submit = async (displayName: string, email: string) => {
      const name = element.querySelector<HTMLInputElement>('#displayName');
      const mail = element.querySelector<HTMLInputElement>('#email');
      if (!name || !mail) throw new Error('form not rendered');
      name.value = displayName;
      name.dispatchEvent(new Event('input'));
      mail.value = email;
      mail.dispatchEvent(new Event('input'));
      element.querySelector<HTMLFormElement>('form')?.dispatchEvent(new Event('submit'));
      await fixture.whenStable();
    };
    const settle = async (check: () => void) =>
      vi.waitFor(async () => {
        await fixture.whenStable();
        check();
      });
    return { element, submit, settle };
  }

  it('asks for a name and a valid address, and never for a password', async () => {
    const { element, submit } = await render();
    expect(element.querySelector('input[type="password"]')).toBeNull();
    await submit('   ', 'not-an-email');
    http.expectNone('/api/v1/auth/signup');
    expect(element.textContent).toContain('Enter your name and a valid e-mail address.');
  });

  it('sends the trimmed request and shows the same confirmation for every address', async () => {
    const { element, submit, settle } = await render();
    await submit('  Nia Ortiz ', ' nia@example.com ');
    const request = http.expectOne('/api/v1/auth/signup');
    expect(request.request.body).toEqual({ email: 'nia@example.com', displayName: 'Nia Ortiz' });
    request.flush(null, { status: 202, statusText: 'Accepted' });
    await settle(() => {
      const sent = element.querySelector('[data-testid="signup-sent"]')?.textContent ?? '';
      expect(sent).toContain('Check your inbox at nia@example.com');
      expect(sent).toContain('expires in 24 hours');
    });
  });

  it('explains when sign-up is closed or rate limited', async () => {
    const { element, submit, settle } = await render();
    await submit('Nia', 'nia@example.com');
    http.expectOne('/api/v1/auth/signup').flush(null, { status: 404, statusText: 'Not Found' });
    await settle(() =>
      expect(element.querySelector('[data-testid="signup-error"]')?.textContent).toContain('not open'),
    );
    await submit('Nia', 'nia@example.com');
    http.expectOne('/api/v1/auth/signup').flush(null, { status: 429, statusText: 'Too Many Requests' });
    await settle(() =>
      expect(element.querySelector('[data-testid="signup-error"]')?.textContent).toContain('Try again in an hour'),
    );
  });
});
