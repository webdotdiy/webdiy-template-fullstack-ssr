import { handleAuthProxyRequest } from './vendor/proxy';
import { parseCookies } from 'better-auth/cookies';
import {
  NEON_AUTH_SESSION_COOKIE_NAME,
  NEON_AUTH_SESSION_DATA_COOKIE_NAME,
} from './vendor/constants';
import { validateSessionData } from './vendor/session/validator';
import { isStaleViewAs } from './app-admin';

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
 * Whether a request can carry no session: no Authorization header (a bearer token is a session too) and
 * no session token cookie. The cookie test is the vendored session cache's own (a name that merely holds
 * the token cookie's name counts as one), so whatever it would look up still goes to Neon.
 */
function carriesNoSession(request: Request): boolean {
  return (
    !request.headers.has('authorization') &&
    !(request.headers.get('cookie') ?? '').includes(NEON_AUTH_SESSION_COOKIE_NAME)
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
