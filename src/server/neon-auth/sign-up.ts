import { ownOrigin } from '../same-origin';

// readSignUp(request): whether anyone may make an account in this app right now, as
//   Neon Auth itself answers: 'open' (a new email address's first code makes its
//   account), 'closed' (only people added to the app can sign in), or 'unknown' when
//   it can't be read in time. src/routes/sign-in.tsx reads it in its loader.
//
// It is for the page's words only: Neon Auth enforces the setting on every sign-in.
// The person who runs the app changes it in WebDIY, and the page follows within half a
// minute with no publish, so never write the setting into the app's code.
//
// Neon Auth has no address that names the setting. It is read from how Neon refuses a
// sign-up that can never succeed: a one-letter password, which Neon refuses as too short
// only where sign-up is open, and an address under .invalid, which nobody can own. So the
// read makes no account and sends no email.

export type SignUp = 'open' | 'closed' | 'unknown';

const NEVER_AN_ACCOUNT = { email: 'sign-up-check@example.invalid', password: 'x', name: 'x' };

const ANSWERS: Record<string, SignUp> = {
  EMAIL_PASSWORD_SIGN_UP_DISABLED: 'closed',
  EMAIL_AND_PASSWORD_SIGN_UP_IS_NOT_ENABLED: 'closed',
  PASSWORD_TOO_SHORT: 'open',
};

/** How long an answer is used again, and how long it stands in when Neon can't be asked. */
const FRESH_MS = 30_000;
const STAND_IN_MS = 10 * 60_000;
const WAIT_MS = 1_500;

let last: { value: SignUp; at: number } | undefined;

export async function readSignUp(request: Request): Promise<SignUp> {
  const baseUrl = import.meta.env.VITE_NEON_AUTH_URL;

  if (!baseUrl) {
    return 'unknown';
  }

  if (last && Date.now() - last.at < FRESH_MS) {
    return last.value;
  }

  try {
    const answer = await fetch(`${baseUrl}/sign-up/email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ownOrigin(request),
        'x-neon-auth-middleware': 'true',
      },
      body: JSON.stringify(NEVER_AN_ACCOUNT),
      signal: AbortSignal.timeout(WAIT_MS),
    });
    const { code } = (await answer.json()) as { code?: unknown };
    const value = typeof code === 'string' && Object.hasOwn(ANSWERS, code) ? ANSWERS[code] : null;

    if (value) {
      last = { value, at: Date.now() };

      return value;
    }
  } catch {
    // Too slow, or not reachable: the last answer stands in, or the page's words hold either way.
  }

  return last && Date.now() - last.at < STAND_IN_MS ? last.value : 'unknown';
}
