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

const app = new Hono<{ Bindings: Bindings }>()
  .use('*', frameAncestorsSelf)
  .use('*', sameOriginWrites)
  .use('/api/*', cors())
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
