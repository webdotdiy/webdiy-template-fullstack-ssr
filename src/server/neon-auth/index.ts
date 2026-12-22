import { handleAuthProxyRequest } from './vendor/proxy';
import { parseCookies } from 'better-auth/cookies';
import {
  NEON_AUTH_COOKIE_PREFIX,
  NEON_AUTH_SESSION_COOKIE_NAME,
  NEON_AUTH_SESSION_DATA_COOKIE_NAME,
} from './vendor/constants';
import { validateSessionData } from './vendor/session/validator';
import { isStaleViewAs } from './app-admin';
import { readSignUp } from './sign-up';

/*
 * First-party Neon Auth proxy mount (`/api/auth/*`).
 *
 * The browser talks to THIS origin; the worker forwards to the Neon Auth
 * upstream and re-mints the session cookies as first-party, host-only
 * cookies. `domain` is deliberately never set on the proxy config — a
 * host-only cookie keeps each deployed app's session isolated to its own
 * hostname.
 *
 * Configuration comes from the platform-managed variables:
 *   - VITE_NEON_AUTH_URL      (public, .env)  — the upstream base URL
 *   - NEON_AUTH_COOKIE_SECRET (secret binding) — signs the session cache cookie
 *
 * When either is absent the mount answers 501 so the app still builds and
 * runs before a database/auth has been provisioned for the project.
 */

const AUTH_MOUNT_PREFIX = '/api/auth/';

export interface NeonAuthBindings {
  NEON_AUTH_COOKIE_SECRET?: string;
}

export function neonAuthConfigured(env: NeonAuthBindings): boolean {
  return Boolean(import.meta.env.VITE_NEON_AUTH_URL && env.NEON_AUTH_COOKIE_SECRET);
}

export async function handleNeonAuth(request: Request, env: NeonAuthBindings): Promise<Response> {
  const baseUrl = import.meta.env.VITE_NEON_AUTH_URL;
  const cookieSecret = env.NEON_AUTH_COOKIE_SECRET;

  if (!baseUrl || !cookieSecret) {
    return Response.json(
      { error: 'Neon Auth is not provisioned for this project yet.' },
      { status: 501 },
    );
  }

  const { pathname } = new URL(request.url);
  const path = pathname.startsWith(AUTH_MOUNT_PREFIX)
    ? pathname.slice(AUTH_MOUNT_PREFIX.length)
    : '';

  if (!path) {
    return Response.json({ error: 'Missing auth path.' }, { status: 404 });
  }

  // This app's own, not Neon Auth's: whether sign-up is open now, for the words of the sign-in page.
  if (path === 'sign-up-setting' && request.method === 'GET') {
    return Response.json(
      { signUp: await readSignUp(request, 'now') },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  // A visitor with no session cookie and no bearer token is signed out, and Neon Auth answers null for
  // that without looking anything up. Answering it here keeps every signed-out page view from waiting on
  // a round trip to the database's region, and from waking the database when it has scaled to zero.
  if (path === 'get-session' && request.method === 'GET' && carriesNoSession(request)) {
    return Response.json(null);
  }

  // A "view as" session ends an hour after it began, whatever Neon's side says.
  if (path === 'token' && (await cachedSessionIsStaleViewAs(request, cookieSecret))) {
    return Response.json(null, { status: 401 });
  }

  const response = await handleAuthProxyRequest({ request, path, baseUrl, cookieSecret });

  if (path === 'get-session' && request.method === 'GET' && (await answerIsStaleViewAs(response))) {
    return Response.json(null);
  }

  return response;
}

/*
 * Whether a request can carry no session: no Authorization header (a bearer token is a session too), no
 * session token cookie, and no OAuth sign-in to finish. The cookie test is the vendored session cache's
 * own (a name that merely holds the token cookie's name counts as one), so whatever it would look up still
 * goes to Neon. A social sign-in ends with the browser reading get-session with the
 * `neon_auth_session_verifier` parameter and the challenge cookie Neon set when it began, and no token
 * yet: Neon redeems the two for the session and sets its token cookie, so either one sends the read to
 * Neon. The challenge test is a prefix that holds both of that cookie's names: Neon names it
 * `session_challange` and is moving to `session_challenge`.
 */
const OAUTH_VERIFIER_PARAM = 'neon_auth_session_verifier';
const OAUTH_CHALLENGE_COOKIE_PREFIX = `${NEON_AUTH_COOKIE_PREFIX}.session_chall`;

function carriesNoSession(request: Request): boolean {
  const cookies = request.headers.get('cookie') ?? '';

  return (
    !request.headers.has('authorization') &&
    !cookies.includes(NEON_AUTH_SESSION_COOKIE_NAME) &&
    !cookies.includes(OAUTH_CHALLENGE_COOKIE_PREFIX) &&
    !new URL(request.url).searchParams.has(OAUTH_VERIFIER_PARAM)
  );
}

async function cachedSessionIsStaleViewAs(
  request: Request,
  cookieSecret: string,
): Promise<boolean> {
  const cookie = parseCookies(request.headers.get('cookie') ?? '').get(
    NEON_AUTH_SESSION_DATA_COOKIE_NAME,
  );

  if (!cookie) {
    return false;
  }

  const cached = await validateSessionData(cookie, cookieSecret);

  return Boolean(cached.valid && cached.payload?.session && isStaleViewAs(cached.payload.session));
}

async function answerIsStaleViewAs(response: Response): Promise<boolean> {
  if (!response.ok || !(response.headers.get('content-type') ?? '').includes('application/json')) {
    return false;
  }

  try {
    const body = (await response.clone().json()) as {
      session?: { impersonatedBy?: unknown; createdAt?: unknown };
    } | null;

    return Boolean(body?.session && isStaleViewAs(body.session));
  } catch {
    return false;
  }
}
