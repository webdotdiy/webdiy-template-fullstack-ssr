import { ownOrigin } from '../same-origin';

// readSignUp(request): whether anyone may make an account in this app right now, as
//   Neon Auth itself answers: 'open' (a new email address's first code makes its
//   account), 'closed' (only people added to the app can sign in), or 'unknown' when
//   it can't be read in time. src/routes/sign-in.tsx reads it in its loader.
// readSignUp(request, 'now'): the same, never from an older answer. The page asks for it
//   with each code it sends (GET /api/auth/sign-up-setting, in ./index.ts), so it says a
//   code was sent only while sign-up is open.
//
// It is for the page's words only: Neon Auth enforces the setting on every sign-in.
// The person who runs the app changes it in WebDIY, and the page follows within half a
// minute with no publish, so never write the setting into the app's code.
//
// Neon Auth has no address that names the setting. It is read from how Neon refuses a
// sign-up that can never succeed: a one-letter password, which Neon refuses as too short
// only where sign-up is open, and an address under .invalid, which nobody can own. So the
// read makes no account and sends no email. Neon refuses more than a few of them in ten
// seconds, so everyone who asks at the same moment shares one.

export type SignUp = 'open' | 'closed' | 'unknown';

const NEVER_AN_ACCOUNT = { email: 'sign-up-check@example.invalid', password: 'x', name: 'x' };

const ANSWERS: Record<string, SignUp> = {
  EMAIL_PASSWORD_SIGN_UP_DISABLED: 'closed',
  EMAIL_AND_PASSWORD_SIGN_UP_IS_NOT_ENABLED: 'closed',
  PASSWORD_TOO_SHORT: 'open',
};

/** How long an answer is used again, and how long it stands in when Neon can't be asked. */
const FRESH_MS = 30_000;
/** Neon Auth refuses more than a few of these in ten seconds, so 'now' may be this long ago. */
const JUST_NOW_MS = 3_500;
const STAND_IN_MS = 10 * 60_000;
const WAIT_MS = 1_500;

let last: { value: SignUp; at: number } | undefined;
/** The read under way, and the origins it asks from. */
let reading: { from: string; at: number; answer: Promise<SignUp | null> } | undefined;

/**
 * The origins to ask from, in turn: Neon Auth answers only one it trusts. A published
 * site's own address is one. In the dev server the request may carry the preview box's
 * address, which is not, so localhost goes first: Neon trusts it unless that is turned off.
 */
function originsToTry(request: Request): string[] {
  const own = ownOrigin(request);

  return import.meta.env.DEV ? ['http://localhost:5173', own] : [own];
}

async function ask(baseUrl: string, origin: string, signal: AbortSignal): Promise<string | null> {
  const answer = await fetch(`${baseUrl}/sign-up/email`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      'x-neon-auth-middleware': 'true',
    },
    body: JSON.stringify(NEVER_AN_ACCOUNT),
    signal,
  });
  const { code } = (await answer.json()) as { code?: unknown };

  return typeof code === 'string' ? code : null;
}

/** Asks Neon Auth once; null when it is too slow, can't be reached or doesn't say. */
async function readNow(baseUrl: string, origins: string[]): Promise<SignUp | null> {
  try {
    const signal = AbortSignal.timeout(WAIT_MS);

    for (const origin of origins) {
      const code = await ask(baseUrl, origin, signal);

      if (code !== null && Object.hasOwn(ANSWERS, code)) {
        last = { value: ANSWERS[code], at: Date.now() };

        return last.value;
      }

      if (code !== 'INVALID_ORIGIN') {
        break;
      }
    }
  } catch {
    // Too slow, or not reachable.
  }

  return null;
}

/**
 * The answer of the read under way, or of a new one. A read belongs to the request that began
 * it: if that visitor leaves, Cloudflare ends it and it never settles. So nobody waits on
 * another's read for longer than one may take, and one older than that is not joined.
 */
async function readTogether(baseUrl: string, origins: string[]): Promise<SignUp | null> {
  const from = origins.join(' ');

  if (reading?.from === from && Date.now() - reading.at < WAIT_MS) {
    const late = new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), WAIT_MS);
    });

    return Promise.race([reading.answer, late]).catch(() => null);
  }

  const mine = { from, at: Date.now(), answer: readNow(baseUrl, origins) };
  reading = mine;
  const value = await mine.answer;

  if (reading === mine) {
    reading = undefined;
  }

  return value;
}

export async function readSignUp(
  request: Request,
  asOf: 'lately' | 'now' = 'lately',
): Promise<SignUp> {
  const baseUrl = import.meta.env.VITE_NEON_AUTH_URL;

  if (!baseUrl) {
    return 'unknown';
  }

  if (last && Date.now() - last.at < (asOf === 'now' ? JUST_NOW_MS : FRESH_MS)) {
    return last.value;
  }

  const value = await readTogether(baseUrl, originsToTry(request));

  if (value !== null) {
    return value;
  }

  // Not read: the last answer stands in for a page load, or the page's words hold either way.
  return asOf === 'lately' && last && Date.now() - last.at < STAND_IN_MS ? last.value : 'unknown';
}
