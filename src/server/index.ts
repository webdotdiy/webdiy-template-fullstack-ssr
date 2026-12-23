import { Hono, type MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { createRequestHandler } from 'react-router';
import { handleNeonAuth, type NeonAuthBindings } from './neon-auth';
import { ownOrigin, sameOriginWrites } from './same-origin';

/*
 * Binding types stay structural (no Workers-only globals such as `Fetcher`):
 * the browser program type-checks this file through `import type { AppType }`
 * in `src/lib/api.ts`.
 */
type Bindings = NeonAuthBindings & {
  ASSETS: { fetch: (request: Request) => Promise<Response> };
};

/*
 * Routes are chained off `new Hono()` so `AppType` carries every route's input
 * and output types to the typed client in `src/lib/api.ts`. A route registered
 * in a separate `app.get(...)` statement is invisible to the client types.
 *
 * Add routes as modules under `src/server/routes/` and chain them here:
 *   .route('/api/todos', todos)
 *
 * Neon Auth first-party proxy — sessions live as host-only cookies on THIS
 * origin. Answers 501 until the project's database/auth is provisioned.
 * Protect your own routes with `await verifyAuthToken(c.req.raw)` from
 * `./neon-auth/require-user`.
 */
/*
 * Every answer the Worker makes, pages included, refuses to be shown in
 * another site's frame. It is added as a policy of its own, so a policy the
 * app sets still holds. A WebSocket upgrade passes on untouched.
 */
const frameAncestorsSelf: MiddlewareHandler = async (c, next) => {
  await next();

  if (c.res.status === 101) {
    return;
  }

  try {
    c.res.headers.append('Content-Security-Policy', "frame-ancestors 'self'");
  } catch {
    c.res = new Response(c.res.body, c.res);
    c.res.headers.append('Content-Security-Policy', "frame-ancestors 'self'");
  }
};

/*
 * Every answer the Worker makes, pages included, carries these headers unless
 * the route set its own value (the route's wins), and an HTML answer that
 * names no charset gets UTF-8. Permissions-Policy lets this app's own pages
 * ask for the camera, the microphone and the location, and keeps every other
 * site's frame from asking. A browser keeps the Permissions-Policy of the page
 * it loaded first, and a link inside the app loads no new one. So to let an
 * embedded site ask (a video call, a map), change it here for every page: set
 * on one route, it holds only when that page is the first one opened. A
 * WebSocket upgrade passes on untouched.
 */
const DEFAULT_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=(self)',
};

const defaultHeaders: MiddlewareHandler = async (c, next) => {
  await next();

  if (c.res.status === 101) {
    return;
  }

  const missing = Object.entries(DEFAULT_HEADERS).filter(([name]) => !c.res.headers.has(name));
  const type = c.res.headers.get('Content-Type');
  const html =
    type !== null && /^text\/html\s*(;|$)/i.test(type) && !/charset=/i.test(type)
      ? `${type.trim().replace(/;\s*$/, '')}; charset=utf-8`
      : null;

  if (missing.length === 0 && html === null) {
    return;
  }

  const write = (headers: Headers) => {
    for (const [name, value] of missing) {
      headers.set(name, value);
    }

    if (html !== null) {
      headers.set('Content-Type', html);
    }
  };

  try {
    write(c.res.headers);
  } catch {
    c.res = new Response(c.res.body, c.res);
    write(c.res.headers);
  }
};

/*
 * /api/* answers another site's script with no Access-Control-Allow-Origin
 * header, so a browser lets only this app's own pages read it. To open a
 * route to other sites on purpose (a public API), name their origins in this
 * function: it answers a browser's preflight request before a route does, so a
 * cors() on the route alone still leaves that request refused.
 */
const ownOriginOnly = cors({
  origin: (origin, c) => (origin === ownOrigin(c.req.raw) ? origin : null),
});

const app = new Hono<{ Bindings: Bindings }>()
  .use('*', frameAncestorsSelf)
  .use('*', defaultHeaders)
  .use('*', sameOriginWrites)
  .use('/api/*', ownOriginOnly)
  .get('/api/health', (c) => c.json({ ok: true }))
  .all('/api/auth/*', (c) => handleNeonAuth(c.req.raw, c.env));

/*
 * An HTTPException below 500 (csrf()'s 403 among them) answers as it says, on
 * any path. Any other thrown error in an /api/* route: the stack goes to the
 * dev server's log, and only the dev server's answer carries it. A published
 * app answers a generic 500. An error on any other path is thrown on.
 */
app.onError((err, c) => {
  if (err instanceof HTTPException && err.status < 500) {
    return err.getResponse();
  }

  // A page's error is React Router's and the dev server's to show; only /api/* answers JSON.
  if (!new URL(c.req.url).pathname.startsWith('/api/')) {
    throw err;
  }

  console.error(`[api] ${c.req.method} ${new URL(c.req.url).pathname} failed:`, err);

  if (import.meta.env.DEV) {
    return c.json(
      {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      },
      500,
    );
  }

  return c.json({ error: 'Internal Server Error' }, 500);
});

// An /api/* path no route matches is a JSON 404, never a page.
app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

/*
 * Every other path is a page: React Router renders it on the server. Loaders
 * and actions read bindings with `import { env } from 'cloudflare:workers'`;
 * no load context is passed (React Router 8 refuses a plain object here).
 */
const renderPage = createRequestHandler(
  () => import('virtual:react-router/server-build'),
  import.meta.env.MODE,
);

app.all('*', (c) => renderPage(c.req.raw));

/*
 * Inside the preview's box the dev server hands the Worker the box's own
 * address as the request URL. Every route gets the request with its URL on
 * the origin ownOrigin(request) names instead, so React Router's action
 * check, csrf(), redirects and links read the preview's address. The URL
 * changes only when ownOrigin names another host (the published site's is
 * its own). Build an absolute address from the request URL, never from Host
 * or X-Forwarded-*.
 */
function ownRequest(request: Request): Request {
  const url = new URL(request.url);
  const own = new URL(ownOrigin(request));

  return own.host === url.host
    ? request
    : new Request(`${own.origin}${url.pathname}${url.search}`, request);
}

type FetchArgs = Parameters<typeof app.fetch>;

export type AppType = typeof app;
export default {
  fetch: (request: FetchArgs[0], env: FetchArgs[1], ctx: FetchArgs[2]) =>
    app.fetch(ownRequest(request), env, ctx),
};
