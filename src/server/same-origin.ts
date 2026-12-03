import type { MiddlewareHandler } from 'hono';

// Every *.website.diy app is one site to a browser, so this app's sign-in
// cookies ride requests from other WebDIY apps.
// sameOriginWrites: answers 403 to a write carrying a sign-in cookie that didn't
//   come from this app's own pages: Sec-Fetch-Site must be same-origin or, without
//   it, Origin must equal ownOrigin(request). A form posted inside a frame fails
//   too. GET, HEAD and OPTIONS pass; a request with no sign-in cookie goes on to
//   its route; /api/auth/callback/* (a provider's post back) is skipped.
// ownOrigin(request): the request URL's origin; inside the preview's box (a
//   localhost URL or the box's own e2b address), https:// plus the
//   X-WebDIY-Forwarded-Host WebDIY's preview proxy sets, else X-Forwarded-Host.
// SIGN_IN_COOKIE_PREFIXES: add the prefix of any cookie this app's server reads
//   to act for a person.

export const SIGN_IN_COOKIE_PREFIXES: readonly string[] = ['__Secure-neon-auth.'];

export const CROSS_SITE_ERROR = 'This request didn’t come from this app’s own pages.';

const SIGN_IN_CALLBACK_PATH = /^\/api\/auth\/callback\/[A-Za-z0-9_-]+$/;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const FRAME_DESTINATIONS = new Set(['iframe', 'frame', 'fencedframe']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const E2B_BOX_HOST = /^\d{1,5}-[a-z0-9]{8,40}(?:-[a-z0-9]+)?\.e2b\.(?:app|dev)$/;
const PREVIEW_HOST =
  /^preview--[a-z0-9-]+\.(?:website\.diy|staging\.website\.diy|dev\.website\.diy|website\.test)$/;
const PERCENT_BYTE = /%([0-9a-f]{2})/gi;
const URL_DROPPED = /[\t\n\r]/g;
const MAX_DECODES = 8;

function holdsPreviewToken(search: string): boolean {
  let text = search;

  for (let round = 0; round <= MAX_DECODES; round += 1) {
    text = text.replace(URL_DROPPED, '');

    if (text.toLowerCase().includes('webdiy-token')) {
      return true;
    }

    const decoded = text.replace(PERCENT_BYTE, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );

    if (decoded === text) {
      return false;
    }

    text = decoded;
  }

  return true;
}

export function ownOrigin(request: Request): string {
  const url = new URL(request.url);

  if (!LOOPBACK_HOSTS.has(url.hostname) && !E2B_BOX_HOST.test(url.hostname)) {
    return url.origin;
  }

  if (holdsPreviewToken(url.search)) {
    return url.origin;
  }

  const forwarded = (
    request.headers.get('x-webdiy-forwarded-host') ?? request.headers.get('x-forwarded-host')
  )
    ?.split(',')[0]
    .trim()
    .toLowerCase();

  if (!forwarded || (forwarded !== url.host && !PREVIEW_HOST.test(forwarded))) {
    return url.origin;
  }

  try {
    const outside = new URL(`https://${forwarded}`);
    return outside.host === forwarded ? outside.origin : url.origin;
  } catch {
    return url.origin;
  }
}

export function isSameOriginWrite(request: Request): boolean {
  if (SAFE_METHODS.has(request.method.toUpperCase())) {
    return true;
  }

  const destination = request.headers.get('sec-fetch-dest')?.trim().toLowerCase();

  if (destination && FRAME_DESTINATIONS.has(destination)) {
    return false;
  }

  const site = request.headers.get('sec-fetch-site');

  if (site !== null) {
    return site.trim().toLowerCase() === 'same-origin';
  }

  const origin = request.headers.get('origin');

  return Boolean(origin) && origin !== 'null' && origin === ownOrigin(request);
}

export function carriesSignInCookie(request: Request): boolean {
  const header = request.headers.get('cookie');

  if (!header) {
    return false;
  }

  return header
    .split(';')
    .map((pair) => pair.split('=')[0].trim())
    .some((name) => SIGN_IN_COOKIE_PREFIXES.some((prefix) => name.startsWith(prefix)));
}

export const sameOriginWrites: MiddlewareHandler = async (c, next) => {
  const request = c.req.raw;

  if (
    !SIGN_IN_CALLBACK_PATH.test(new URL(request.url).pathname) &&
    !isSameOriginWrite(request) &&
    carriesSignInCookie(request)
  ) {
    return c.json({ error: CROSS_SITE_ERROR }, 403);
  }

  await next();
};
