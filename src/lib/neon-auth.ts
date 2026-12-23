import { useSyncExternalStore } from 'react';

/*
 * Sign-in for the app's users, through this app's own `/api/auth/*` proxy,
 * never directly at the Neon Auth upstream. First-party cookies on the app's
 * origin are what make sessions work in every browser (Safari/ITP blocks the
 * third-party-cookie client-direct mode).
 *
 * Every page is also rendered on the server, where there is no browser
 * session and no page address for the client. So this module is safe to
 * import anywhere, a route module included: the auth SDK is loaded only in the
 * browser, on first use, and never when this module loads.
 *
 * Everything you need is here; there is no need to read the SDK in
 * node_modules.
 *
 *   In a component (it renders on the server too):
 *     const { data, isPending, error } = useAuthSession();
 *     // isPending: true on the server and until the browser's first answer.
 *     //   When the page comes back into view the session is read again, and
 *     //   a signed-out answer stays meanwhile, so a form keeps what was typed.
 *     // data: null when signed out; else { user, session }, with
 *     //   data.user.id (text, the same value as auth.user_id() in SQL),
 *     //   data.user.email, data.user.name.
 *
 *   Signing people in, and new people up, is done already: src/routes/sign-in.tsx
 *   is a finished page at /sign-in. Change its look, words and settings in
 *   src/features/sign-in/sign-in-look.tsx, and never write another sign-in form or
 *   call the sign-in methods yourself. src/features/sign-in/sign-in-logic.ts's
 *   notes show how to send people to it, and a page only signed-in people may see.
 *
 *   In an event handler, an effect or a clientLoader (browser only):
 *     const auth = await getAuthClient();
 *     await auth.updateUser({ name });
 *     await auth.signOut();
 *     // A refused request (/api/auth answering 501 before the database is
 *     // turned on, say) throws: wrap the call in try/catch and show
 *     // error.message. useAuthSession() follows a sign-in or sign-out by
 *     // itself, a moment after the await.
 *
 *   For the Data API or this app's own protected /api/* routes:
 *     const token = await getAuthToken(); // null when signed out
 *     // `Authorization: Bearer <token>`; createDataClient() in
 *     // src/lib/neon-data.ts attaches it already. To a protected /api/*
 *     // route, such as src/server/routes/example-server-write.ts once it is
 *     // mounted at /api/tasks, send it with the typed client (src/lib/api.ts),
 *     // and send nothing when signed out:
 *     if (!token) return; // signed out: show the sign-in form instead
 *     const res = await api.api.tasks.$post({ json: { projectId, title } }, { headers: { Authorization: `Bearer ${token}` } });
 *
 * Never call getAuthClient() or getAuthToken() in a loader, an action, a
 * component's render or server code: they throw there. A loader or action has
 * no token to check either: a page load sends no `Authorization` header, so
 * `verifyAuthToken(request)` is null there. Load what only a signed-in user
 * may see in the browser (a clientLoader or an effect, through the Data API or
 * this app's /api/* routes), and never read the session cookie yourself. This
 * app's /api/* routes read the caller with `await verifyAuthToken(c.req.raw)`
 * (src/server/neon-auth/require-user.ts).
 *
 * Until the project's database is turned on, neonAuthEnabled is false and
 * /api/auth/* answers 501.
 */

/** Whether this project has Neon Auth provisioned (false until the database integration is enabled). */
export const neonAuthEnabled = Boolean(import.meta.env.VITE_NEON_AUTH_URL);

function serverUse(name: string): Error {
  return new Error(
    `${name} runs in the browser only, and this call ran on the server. In a component, read the ` +
      `session with useAuthSession(); call ${name} in an event handler, an effect or a clientLoader. ` +
      'A loader or action has no token to check: a page load sends no Authorization header, so verifyAuthToken(request) ' +
      'is null there. Load what only a signed-in user may see in the browser (a clientLoader or an effect, through the ' +
      "Data API or this app's /api/* routes), and never read the session cookie yourself. This app's /api/* routes " +
      'read the caller with `await verifyAuthToken(c.req.raw)` (src/server/neon-auth/require-user.ts).',
  );
}

function isBrowser(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

/*
 * What ends the session reads under way. The auth client gives everyone who
 * reads the session one request's answer, so while a request is never answered
 * every later read waits on it too, and nothing more is sent. Ending it is what
 * lets the next read send its own.
 */
let sessionReads = new AbortController();

function endSessionReads(): void {
  sessionReads.abort();
  sessionReads = new AbortController();
}

async function makeAuthClient() {
  // The adapter's own entry: the package's main React entry also holds Neon's whole sign-in UI library.
  const [{ createAuthClient }, { BetterAuthReactAdapter }] = await Promise.all([
    import('@neondatabase/neon-js/auth'),
    import('@neondatabase/neon-js/auth/react/adapters'),
  ]);

  // The client needs an absolute address: this page's origin, then the proxy's path.
  const made = createAuthClient(new URL('/api/auth', window.location.origin).toString(), {
    adapter: BetterAuthReactAdapter({
      fetchOptions: {
        onRequest(request) {
          if (new URL(request.url, window.location.origin).pathname.endsWith('/get-session')) {
            request.signal = sessionReads.signal;
          }
        },
      },
    }),
  });

  watchReturns(made);

  return made;
}

export type AuthClient = Awaited<ReturnType<typeof makeAuthClient>>;

let client: AuthClient | undefined;
let loading: Promise<AuthClient> | undefined;

/** The browser's auth client, loaded on the first call. Throws when called on the server. */
export function getAuthClient(): Promise<AuthClient> {
  if (!isBrowser()) {
    throw serverUse('getAuthClient()');
  }

  if (client) {
    return Promise.resolve(client);
  }

  loading ??= makeAuthClient().then(
    (made) => {
      client = made;

      return made;
    },
    (error: unknown) => {
      // A failed load (the network dropped the chunk) is tried again on the next call.
      loading = undefined;
      throw error;
    },
  );

  return loading;
}

/** The signed-in session as the auth client reports it: `data` is null when signed out. */
export type AuthSession = ReturnType<AuthClient['useSession']>;

interface SessionStore {
  get(): AuthSession;
  listen(onChange: () => void): () => void;
}

// What the server renders, and what the browser shows until the session has been read: signed out, pending.
const SERVER_SESSION = {
  data: null,
  error: null,
  isPending: true,
  isRefetching: false,
  refetch: async () => {},
} as unknown as AuthSession;

let loadFailure: AuthSession | undefined;

function sessionStore(made: AuthClient): SessionStore {
  return made.$store.atoms.session as unknown as SessionStore;
}

function subscribeToSession(onChange: () => void): () => void {
  let stop: (() => void) | undefined;
  let stopped = false;

  getAuthClient().then(
    (made) => {
      if (stopped) {
        return;
      }

      loadFailure = undefined;
      stop = sessionStore(made).listen(onChange);
      onChange();
    },
    (error: unknown) => {
      console.error('[auth] the auth client could not load:', error);
      loadFailure = { ...SERVER_SESSION, isPending: false, error } as AuthSession;
      onChange();
    },
  );

  return () => {
    stopped = true;
    stop?.();
  };
}

/*
 * Better Auth reads the session again each time the page comes back into view
 * (or the network comes back), and while signed out it marks that read pending
 * again: better-auth issue #12074. A component that shows a placeholder while
 * pending would then unmount a sign-in form on every return to the tab, losing
 * its step and the code typed so far. So while signed out, a read started by
 * a return keeps the last answer until the new one arrives. Every other read,
 * the one after a sign-in included, stays pending, so a guarded page waits for
 * the new session instead of sending the person back to sign in.
 *
 * Remove this (readSession returns the store's value as it is) once the
 * installed better-auth carries better-auth PR #12778, which marks such reads
 * isRefetching instead. It does when, signed out, isPending stays false after
 * leaving the tab for more than five seconds and coming back.
 */
const RETURN_READ_MS = 1000;

let returning = false;
let returnReadAt = Number.NEGATIVE_INFINITY;
let lastSettled: AuthSession | undefined;
let holdLastSettled = false;
let decidedFor: AuthSession | undefined;

interface SignalStore {
  listen(onChange: () => void): () => void;
}

function watchReturns(made: AuthClient): void {
  const returned = () => {
    returning = true;
    setTimeout(() => {
      returning = false;
    }, 0);
  };

  // Capture: these run before Better Auth's own listeners for the same event.
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.visibilityState === 'visible') {
        returned();
      }
    },
    true,
  );
  window.addEventListener('online', returned, true);

  // Better Auth starts a read by flipping this signal. Flipped while a return is
  // being handled, the read is the return's; a return Better Auth skips (it
  // reads at most once in five seconds) flips nothing and marks no read. A
  // release without this signal only loses the holding of that answer.
  (made.$store.atoms.$sessionSignal as unknown as SignalStore | undefined)?.listen(() => {
    if (returning) {
      returnReadAt = Date.now();
    }
  });
}

function settledSession(current: AuthSession): AuthSession {
  if (!current.isPending) {
    lastSettled = current;

    return current;
  }

  if (!lastSettled) {
    return current;
  }

  // Better Auth makes one pending value per read: decide once for each, and let
  // a return mark only the first read after it.
  if (current !== decidedFor) {
    decidedFor = current;
    holdLastSettled = lastSettled.data === null && Date.now() - returnReadAt < RETURN_READ_MS;
    returnReadAt = Number.NEGATIVE_INFINITY;
  }

  return holdLastSettled ? lastSettled : current;
}

function readSession(): AuthSession {
  if (client) {
    return settledSession(sessionStore(client).get());
  }

  return loadFailure ?? SERVER_SESSION;
}

function readServerSession(): AuthSession {
  return SERVER_SESSION;
}

/**
 * The session, in any component. On the server and during hydration it is
 * signed out and pending; in the browser it then follows the auth client
 * (the first read asks `/api/auth/get-session`), keeping a signed-out answer
 * while a read started by a return to the page is under way.
 */
export function useAuthSession(): AuthSession {
  return useSyncExternalStore(subscribeToSession, readSession, readServerSession);
}

/**
 * Reads the session from the server now and resolves to the answer, which every
 * useAuthSession() then shows too; `error` is set when it couldn't be read, or
 * wasn't answered within `giveUpMs`, and the next read is then a new request. The
 * finished sign-in page uses it after a sign-in. Browser only.
 */
export async function refreshAuthSession(giveUpMs: number): Promise<AuthSession> {
  const store = sessionStore(await getAuthClient());
  // A session already read is kept: ending a read would show the person signed out.
  const givingUp = setInterval(() => {
    if (!store.get().data) {
      endSessionReads();
    }
  }, giveUpMs);

  try {
    await store.get().refetch();

    // Another read started meanwhile: its answer is the one to give.
    while (store.get().isPending) {
      await new Promise<void>((resolve) => {
        const stop = store.listen(() => {
          stop();
          resolve();
        });
      });
    }

    return store.get();
  } finally {
    clearInterval(givingUp);
  }
}

/**
 * A short-lived JWT for the signed-in user: attach as
 * `Authorization: Bearer <token>` on Data API queries and this app's own
 * protected /api/* routes. Null when signed out. Browser only.
 */
export async function getAuthToken(): Promise<string | null> {
  if (!isBrowser()) {
    throw serverUse('getAuthToken()');
  }

  const res = await fetch('/api/auth/token', { credentials: 'include' });

  if (!res.ok) {
    return null;
  }

  const data = (await res.json().catch(() => null)) as { token?: string } | null;

  return data?.token ?? null;
}
