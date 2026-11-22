import { extractNeonAuthCookies } from './vendor/utils/cookies';
import { CROSS_SITE_ERROR, isSameOriginWrite, ownOrigin } from '../same-origin';

// App-admin checks, read live from Neon Auth on every call (never cached).
// readLiveSession(request): the caller's session from Neon's get-session, or null.
//   A "view as" session over an hour old reads as null.
// requireAppAdmin(c): the session of an app admin (a role entry exactly `admin`, not
//   banned); 401 with no session, 403 otherwise. Use it before DATABASE_URL
//   in every admin route.
// requireRecentSignIn(c, maxAgeMs): the session when the sign-in is recent
//   (15 minutes by default) and not a "view as". Use it before "Delete my account".
// neonAuthPost(c, path, body): a POST to Neon's auth API with the person's
//   cookies and the app's own origin, which Neon requires.
// Each refuses a write that didn't come from the app's own pages (same-origin.ts).

export interface LiveSession {
  userId: string;
  roles: string[];
  banned: boolean;
  createdAt: Date;
  impersonatedBy: string | null;
}

interface HelperContext {
  req: { raw: Request };
}

export const VIEW_AS_MAX_AGE_MS = 60 * 60 * 1000;
export const RECENT_SIGN_IN_MAX_AGE_MS = 15 * 60 * 1000;

const SESSION_TOKEN_COOKIE = '__Secure-neon-auth.session_token';
const DONT_REMEMBER_COOKIE = '__Secure-neon-auth.dont_remember';
const NOT_PROVISIONED = 'Neon Auth is not provisioned for this project yet.';

const refusal = (status: number, body: Record<string, string>): Response =>
  Response.json(body, { status });

function requestCookie(request: Request, name: string): string | null {
  for (const pair of (request.headers.get('cookie') ?? '').split(';')) {
    const at = pair.indexOf('=');

    if (at > 0 && pair.slice(0, at).trim() === name) {
      return `${name}=${pair.slice(at + 1).trim()}`;
    }
  }

  return null;
}

/** Better Auth's own rule: the role split on "," with no trimming; an empty role is `user`. */
export function roleList(role: unknown): string[] {
  return typeof role === 'string' && role.length > 0 ? role.split(',') : ['user'];
}

export function isStaleViewAs(
  session: { impersonatedBy?: unknown; createdAt?: unknown },
  now = Date.now(),
): boolean {
  if (!session.impersonatedBy) {
    return false;
  }

  const createdAt = new Date(session.createdAt as string).getTime();

  return !Number.isFinite(createdAt) || now - createdAt > VIEW_AS_MAX_AGE_MS;
}

export async function readLiveSession(request: Request): Promise<LiveSession | null> {
  const baseUrl = import.meta.env.VITE_NEON_AUTH_URL;
  const token = requestCookie(request, SESSION_TOKEN_COOKIE);

  if (!baseUrl || !token) {
    return null;
  }

  const dontRemember = requestCookie(request, DONT_REMEMBER_COOKIE);

  try {
    const response = await fetch(`${baseUrl}/get-session?disableRefresh=true`, {
      headers: { Cookie: dontRemember ? `${token}; ${dontRemember}` : token },
      signal: AbortSignal.timeout(3000),
    });

    if (!response.ok) {
      return null;
    }

    const body = (await response.json()) as {
      session?: { createdAt?: unknown; impersonatedBy?: unknown } | null;
      user?: { id?: unknown; role?: unknown; banned?: unknown } | null;
    } | null;
    const session = body?.session;
    const user = body?.user;

    if (!session || !user || typeof user.id !== 'string' || isStaleViewAs(session)) {
      return null;
    }

    const createdAt = new Date(session.createdAt as string);

    if (Number.isNaN(createdAt.getTime())) {
      return null;
    }

    return {
      userId: user.id,
      roles: roleList(user.role),
      banned: user.banned === true,
      createdAt,
      impersonatedBy: typeof session.impersonatedBy === 'string' ? session.impersonatedBy : null,
    };
  } catch {
    return null;
  }
}

export async function requireAppAdmin(c: HelperContext): Promise<LiveSession | Response> {
  if (!isSameOriginWrite(c.req.raw)) {
    return refusal(403, { error: CROSS_SITE_ERROR });
  }

  const session = await readLiveSession(c.req.raw);

  if (!session) {
    return refusal(401, { error: 'Sign in to continue.' });
  }

  if (!session.roles.includes('admin') || session.banned) {
    return refusal(403, { error: 'Only app admins can do this.' });
  }

  return session;
}

export async function requireRecentSignIn(
  c: HelperContext,
  maxAgeMs: number = RECENT_SIGN_IN_MAX_AGE_MS,
): Promise<LiveSession | Response> {
  if (!isSameOriginWrite(c.req.raw)) {
    return refusal(403, { error: CROSS_SITE_ERROR });
  }

  const session = await readLiveSession(c.req.raw);

  if (!session) {
    return refusal(401, { error: 'Sign in to continue.' });
  }

  if (session.impersonatedBy || Date.now() - session.createdAt.getTime() > maxAgeMs) {
    return refusal(403, { error: 'Sign in again to continue.', code: 'sign_in_again' });
  }

  return session;
}

export async function neonAuthPost(
  c: HelperContext,
  path: string,
  body: unknown,
): Promise<Response> {
  const request = c.req.raw;

  if (!isSameOriginWrite(request)) {
    return refusal(403, { error: CROSS_SITE_ERROR });
  }

  const baseUrl = import.meta.env.VITE_NEON_AUTH_URL;

  if (!baseUrl) {
    return refusal(501, { error: NOT_PROVISIONED });
  }

  const upstream = await fetch(`${baseUrl}/${path.replace(/^\/+/, '')}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: extractNeonAuthCookies(request.headers),
      Origin: ownOrigin(request),
      'x-neon-auth-middleware': 'true',
    },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(10000),
  });

  // Neon's answer without its cookies: a server call never changes the browser's sign-in.
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' },
  });
}
