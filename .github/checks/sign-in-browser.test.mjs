// The sign-in page itself, in Chromium, Firefox and WebKit.
//
//   node --test '.github/checks/*.test.mjs'
//
// `.github/` is the template repository's own: WebDIY leaves it out of every project made from the template.
//
// The check builds a copy of the template with a home page, a page only signed-in people may see and a sign-in page
// with passwords on, serves it with `wrangler dev` over https (a session cookie needs it), and stands Neon Auth in
// with a small server here that keeps accounts, codes and sessions and answers as Neon Auth does. Then it does what a
// person does: types, pastes, leaves the tab, reloads, uses the keyboard alone, waits, loses the connection.
//
// Playwright is not one of the template's packages: it is found through SIGN_IN_PLAYWRIGHT (the folder of an installed
// `playwright` or `@playwright/test`) or by name. Without it, or without one of the three browsers, those tests are
// skipped and say so, unless SIGN_IN_REQUIRE_BROWSERS=1, which a gate that must prove the page sets.
// SIGN_IN_BROWSERS=chromium,webkit runs only those named.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const REQUIRED = process.env.SIGN_IN_REQUIRE_BROWSERS === '1';
const BROWSERS = (process.env.SIGN_IN_BROWSERS ?? 'chromium,firefox,webkit').split(',');
const LEFT_OUT = new Set(['node_modules', 'dist', '.react-router', '.wrangler', '.git', '.github']);
const LOCAL_ORIGIN = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;
const TOKEN_COOKIE = '__Secure-neon-auth.session_token';

async function findPlaywright() {
  const from = process.env.SIGN_IN_PLAYWRIGHT;

  for (const name of from ? [from] : ['playwright', '@playwright/test']) {
    try {
      const found = from
        ? pathToFileURL(createRequire(path.join(from, 'package.json')).resolve(from)).href
        : name;
      const module = await import(found);
      return module.chromium ? module : module.default;
    } catch {
      // Not here: the next name, or none.
    }
  }

  return null;
}

const playwright = await findPlaywright();

/** Neon Auth, stood in: what it keeps, and how it answers the calls the page and the template's proxy make. */
function neonAuth() {
  const auth = {
    signUp: 'closed',
    /** Every read of the setting is refused, as Neon Auth does when it is asked too often. */
    signUpUnread: false,
    /** While set, every read of the setting waits for it. */
    signUpHeld: null,
    accounts: new Map(),
    codes: new Map(),
    sessions: new Map(),
    asked: [],
    /** Answers the next request to a path with this status and body instead. */
    instead: new Map(),
    keepsCookie: true,
    code: '482913',
    origins: new Set(),
  };
  const LONG_AGO = '2026-01-01T00:00:00.000Z';
  const user = (account) => ({
    id: account.id,
    email: account.email,
    name: account.name,
    emailVerified: true,
    createdAt: account.createdAt ?? LONG_AGO,
    updatedAt: account.createdAt ?? LONG_AGO,
  });
  const refuse = (status, code, message) => ({ status, body: { code, message } });
  const start = (account) => {
    const token = `check-token-${auth.sessions.size + 1}`;
    auth.sessions.set(token, { account, createdAt: new Date().toISOString() });

    return {
      status: 200,
      body: { token, user: user(account) },
      cookie: auth.keepsCookie ? token : null,
    };
  };
  const answers = {
    'sign-up/email': () =>
      auth.signUpUnread
        ? refuse(429, undefined, 'Too many requests. Please try again later.')
        : auth.signUp === 'closed'
          ? refuse(
              400,
              'EMAIL_PASSWORD_SIGN_UP_DISABLED',
              'Email and password sign up is not enabled',
            )
          : refuse(400, 'PASSWORD_TOO_SHORT', 'Password too short'),
    'email-otp/send-verification-otp'({ email }) {
      if (auth.signUp === 'open' || auth.accounts.has(email)) {
        auth.codes.set(email, { code: auth.code, tries: 0 });
      }

      return { status: 200, body: { success: true } };
    },
    'sign-in/email-otp'({ email, otp }) {
      const kept = auth.codes.get(email);

      if (!kept) {
        return refuse(400, 'INVALID_OTP', 'Invalid OTP');
      }

      if (kept.tries >= 3) {
        auth.codes.delete(email);

        return refuse(403, 'TOO_MANY_ATTEMPTS', 'Too many attempts');
      }

      if (kept.code !== otp) {
        kept.tries += 1;

        return refuse(400, 'INVALID_OTP', 'Invalid OTP');
      }

      auth.codes.delete(email);

      if (!auth.accounts.has(email)) {
        auth.accounts.set(email, {
          id: `user-${auth.accounts.size + 1}`,
          email,
          name: '',
          createdAt: new Date().toISOString(),
        });
      }

      return start(auth.accounts.get(email));
    },
    'sign-in/email'({ email, password }) {
      const account = auth.accounts.get(email);

      return account?.password && account.password === password
        ? start(account)
        : refuse(401, 'INVALID_EMAIL_OR_PASSWORD', 'Invalid email or password');
    },
    'get-session'(_, token) {
      const { account, createdAt } = auth.sessions.get(token) ?? {};

      return {
        status: 200,
        body: account
          ? {
              session: {
                id: `session-${token}`,
                userId: account.id,
                token,
                expiresAt: '2099-01-01T00:00:00.000Z',
                createdAt,
                updatedAt: createdAt,
              },
              user: user(account),
            }
          : null,
      };
    },
    'update-user'({ name }, token) {
      const { account } = auth.sessions.get(token) ?? {};

      if (!account) {
        return refuse(401, 'UNAUTHORIZED', 'Unauthorized');
      }

      account.name = name;

      return { status: 200, body: { status: true }, cookie: token };
    },
    'sign-out'(_, token) {
      auth.sessions.delete(token);

      return { status: 200, body: { success: true }, cookie: '' };
    },
  };
  const server = http.createServer(async (req, res) => {
    let text = '';

    for await (const chunk of req) {
      text += chunk;
    }

    const name = new URL(req.url, 'http://neon').pathname.replace('/neondb/auth/', '');
    const token = new RegExp(`${TOKEN_COOKIE}=([^;]+)`).exec(req.headers.cookie ?? '')?.[1];
    const body = text ? JSON.parse(text) : {};
    auth.asked.push({ name, body });
    // Neon Auth answers only an origin it trusts: the served app's own (`wrangler dev` may write its address
    // another way, so its host alone is compared).
    const foreign = req.method === 'POST' && !LOCAL_ORIGIN.test(req.headers.origin ?? '');
    auth.origins.add(req.headers.origin ?? 'none');
    const instead = foreign
      ? refuse(403, 'INVALID_ORIGIN', 'Invalid origin')
      : auth.instead.get(name);
    auth.instead.delete(name);

    if (name === 'sign-up/email') {
      await auth.signUpHeld;
    }

    const answer = instead ?? answers[name]?.(body, token) ?? refuse(404, 'NOT_FOUND', 'Not found');
    const cookies =
      answer.cookie === undefined || answer.cookie === null
        ? {}
        : {
            'set-cookie': `${TOKEN_COOKIE}=${answer.cookie}; Path=/; Secure; HttpOnly; SameSite=None${answer.cookie ? '' : '; Max-Age=0'}`,
          };
    res.writeHead(answer.status, { 'content-type': 'application/json', ...cookies });
    res.end(JSON.stringify(answer.body));
  });

  return Object.assign(auth, {
    server,
    reset() {
      Object.assign(auth, {
        signUp: 'closed',
        signUpUnread: false,
        signUpHeld: null,
        asked: [],
        keepsCookie: true,
        code: '482913',
      });
      auth.accounts.clear();
      auth.codes.clear();
      auth.sessions.clear();
      auth.instead.clear();
    },
    count: (name) => auth.asked.filter((a) => a.name === name).length,
  });
}

const HOME = `import { getAuthClient, useAuthSession } from '@/lib/neon-auth';

export default function Home() {
  const { data, isPending } = useAuthSession();
  return (
    <main>
      <h1>Home</h1>
      <p data-who="">{isPending ? 'reading' : data ? \`\${data.user.email} (\${data.user.name || 'no name'})\` : 'signed out'}</p>
      <button type="button" onClick={() => void getAuthClient().then((auth) => auth.signOut())}>Sign out</button>
    </main>
  );
}
`;
const BOOKINGS = `import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { signInPath } from '@/features/sign-in/sign-in-logic';
import { useAuthSession } from '@/lib/neon-auth';

export default function Bookings() {
  const { data, isPending } = useAuthSession();
  const navigate = useNavigate();
  useEffect(() => {
    if (!isPending && !data) navigate(signInPath('/bookings?day=2'), { replace: true });
  }, [data, isPending, navigate]);
  if (!data) return null;
  return <h1>Bookings of {data.user.email}</h1>;
}
`;
const WITH_PASSWORD = `import type { Route } from './+types/check-password';
import { useSignIn } from '@/features/sign-in/sign-in-logic';
import { SIGN_IN, SignInLook } from '@/features/sign-in/sign-in-look';

export const loader = () => ({ signUp: 'closed' as const, maybeSignedIn: false });

export default function CheckPassword({ loaderData }: Route.ComponentProps) {
  return <SignInLook flow={useSignIn(loaderData, { ...SIGN_IN, password: true })} />;
}
`;
const ROUTES = `import { type RouteConfig, index, route } from '@react-router/dev/routes';

export default [
  index('routes/home.tsx'),
  route('sign-in', 'routes/sign-in.tsx'),
  route('bookings', 'routes/bookings.tsx'),
  route('check-password', 'routes/check-password.tsx'),
] satisfies RouteConfig;
`;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Builds the copy against the stood-in Neon Auth and serves it; resolves to its address and how to stop it. */
async function serveApp(neonPort) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sign-in-browser-')));
  const copy = (from, to) => {
    fs.mkdirSync(to, { recursive: true });

    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (LEFT_OUT.has(entry.name)) {
        continue;
      }

      const [src, dest] = [path.join(from, entry.name), path.join(to, entry.name)];

      if (entry.isDirectory()) {
        copy(src, dest);
      } else {
        fs.copyFileSync(src, dest);
      }
    }
  };
  copy(ROOT, dir);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  const put = (rel, source) => fs.writeFileSync(path.join(dir, rel), source);
  put('src/routes/home.tsx', HOME);
  put('src/routes/bookings.tsx', BOOKINGS);
  put('src/routes/check-password.tsx', WITH_PASSWORD);
  put('src/routes.ts', ROUTES);

  // Each page load asks whether sign-up is open, so a test can switch it (sign-in.test.mjs checks the half minute).
  const reader = fs.readFileSync(path.join(dir, 'src/server/neon-auth/sign-up.ts'), 'utf8');
  for (const line of ['const FRESH_MS = 30_000;', 'STAND_IN_MS = 10 *', 'JUST_NOW_MS = 3_500;']) {
    assert.ok(reader.includes(line), line);
  }

  put(
    'src/server/neon-auth/sign-up.ts',
    reader
      .replace('const FRESH_MS = 30_000;', 'const FRESH_MS = 0;')
      .replace('STAND_IN_MS = 10 *', 'STAND_IN_MS = 0 *')
      .replace('JUST_NOW_MS = 3_500;', 'JUST_NOW_MS = 0;'),
  );

  const env = {
    ...process.env,
    VITE_NEON_AUTH_URL: `http://127.0.0.1:${neonPort}/neondb/auth`,
    FORCE_COLOR: '0',
  };
  const build = spawnSync(process.execPath, ['node_modules/@react-router/dev/bin.cjs', 'build'], {
    cwd: dir,
    encoding: 'utf8',
    env,
  });
  assert.equal(build.status, 0, `react-router build failed:\n${build.stdout}\n${build.stderr}`);

  const [port, inspectorPort] = [await freePort(), await freePort()];
  let output = '';
  const dev = spawn(
    process.execPath,
    [
      'node_modules/wrangler/bin/wrangler.js',
      'dev',
      '--config',
      'dist/server/wrangler.json',
      '--ip',
      '127.0.0.1',
      '--port',
      String(port),
      '--inspector-port',
      String(inspectorPort),
      '--local-protocol',
      'https',
      '--var',
      'NEON_AUTH_COOKIE_SECRET:check-secret-check-secret-check-secret',
      '--log-level',
      'warn',
    ],
    {
      cwd: dir,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    },
  );
  dev.stdout.on('data', (d) => (output += d));
  dev.stderr.on('data', (d) => (output += d));

  const end = (signal) => {
    try {
      process.kill(-dev.pid, signal);
    } catch {
      // The group is gone already.
    }
  };
  const stop = async () => {
    end('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    end('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  };

  const deadline = Date.now() + 90_000;

  while (Date.now() < deadline) {
    const open = await new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.end();
        resolve(true);
      });
      socket.on('error', () => resolve(false));
    });

    if (open) {
      return { base: `https://localhost:${port}`, stop, output: () => output };
    }

    if (dev.exitCode !== null) {
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  await stop();
  throw new Error(`wrangler dev never answered:\n${output}`);
}

const skip =
  playwright || REQUIRED ? false : 'no Playwright found (set SIGN_IN_PLAYWRIGHT to its folder)';

describe('the sign-in page in a browser', { skip }, () => {
  const neon = neonAuth();
  let app;

  before(async () => {
    assert.ok(playwright, 'SIGN_IN_REQUIRE_BROWSERS=1 and no Playwright found');
    await new Promise((resolve) => neon.server.listen(0, '127.0.0.1', resolve));
    app = await serveApp(neon.server.address().port);
  });

  after(async () => {
    await app?.stop();
    neon.server.closeAllConnections?.();
    neon.server.close();
  });

  // On workerd itself, where a request can't outlive its visitor and one request waits on another's work.
  test('pages that ask for the setting at the same moment share one read, and one that leaves holds up nobody', async () => {
    neon.reset();
    const ask = () => {
      const asked = {};
      asked.answer = new Promise((resolve, reject) => {
        asked.request = https.get(
          `${app.base}/api/auth/sign-up-setting`,
          { rejectUnauthorized: false, agent: false },
          async (res) => {
            let text = '';

            for await (const chunk of res) {
              text += chunk;
            }

            resolve({ status: res.statusCode, text });
          },
        );
        asked.request.on('error', reject);
      });

      return asked;
    };
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const reads = () => neon.count('sign-up/email');
    const reached = async (n) => {
      for (let i = 0; i < 100 && reads() < n; i += 1) {
        await pause(20);
      }

      assert.equal(reads(), n);
    };
    const hold = () => {
      let release;
      neon.signUpHeld = new Promise((resolve) => (release = resolve));

      return release;
    };
    const closed = { status: 200, text: '{"signUp":"closed"}' };
    assert.deepEqual(await ask().answer, closed, 'the first request, which starts the Worker');

    const before = reads();
    let release = hold();
    const together = Array.from({ length: 12 }, ask);
    await reached(before + 1);
    await pause(500);
    release();
    assert.deepEqual(await Promise.all(together.map((a) => a.answer)), Array(12).fill(closed));
    assert.equal(reads(), before + 1, 'one read for all twelve');

    release = hold();
    const leaves = ask();
    await reached(before + 2);
    const stays = [ask(), ask()];
    await pause(200);
    leaves.answer.catch(() => {});
    leaves.request.destroy();
    const from = Date.now();

    for (const { answer } of stays) {
      const { status, text } = await answer;
      assert.equal(status, 200, text);
      assert.match(text, /^\{"signUp":"(closed|unknown)"\}$/);
    }

    assert.ok(Date.now() - from < 3_000, 'held no longer than a read may take');
    release();
    await pause(1_600);
    assert.deepEqual(await ask().answer, closed, 'and the next one is read as ever');
  });

  for (const name of BROWSERS) {
    const missing =
      playwright && !REQUIRED && !fs.existsSync(playwright[name].executablePath())
        ? `${name} is not installed`
        : false;

    describe(name, { skip: missing }, () => {
      const EMAIL = 'sam@example.com';
      let browser;
      let home;

      before(async () => {
        // Firefox gets a home folder of its own: with the person's, a headless one can hang as it starts on a Mac.
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-in-home-'));
        browser = await playwright[name].launch({
          timeout: 60_000,
          ...(name === 'firefox'
            ? { env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home } }
            : {}),
        });
      });

      after(async () => {
        await browser?.close();

        // macOS puts folders in a new home that refuse to be deleted until that rule is taken off them.
        if (process.platform === 'darwin') {
          spawnSync('/bin/chmod', ['-RN', home]);
        }

        fs.rmSync(home, { recursive: true, force: true });
      });

      /** One person's browser: Neon Auth as `neonIs` sets it, then what `fn` does. */
      const as = (title, neonIs, fn, options = {}) =>
        test(title, { timeout: 90_000 }, async () => {
          neon.reset();
          neonIs(neon);
          const context = await browser.newContext({
            ignoreHTTPSErrors: true,
            baseURL: app.base,
            ...options,
          });
          context.setDefaultTimeout(15_000);
          const page = await context.newPage();
          const errors = [];
          page.on('pageerror', (error) => {
            // WebKit's words for a request the page left behind when it was left itself.
            if (!/due to access control checks/.test(error.message)) {
              errors.push(error.message);
            }
          });
          page.on('console', (message) => {
            if (/hydrat|did not match|Warning:/i.test(message.text())) {
              errors.push(message.text());
            }
          });

          try {
            await fn(page, context);
            assert.deepEqual(errors, [], 'no error on the page');
          } catch (error) {
            const shown = await page
              .locator('body')
              .innerText()
              .catch(() => '');
            error.message += `\n--- the page at ${page.url()} ---\n${shown.slice(0, 1500)}\n--- asked of Neon Auth ---\n${neon.asked.map((a) => a.name).join(', ')} (from ${[...neon.origins].join(', ')})`;
            throw error;
          } finally {
            await context.close();
          }
        });

      const known = (n) => n.accounts.set(EMAIL, { id: 'user-1', email: EMAIL, name: 'Sam' });
      const open = (n) => (n.signUp = 'open');
      const email = (page) => page.getByLabel('Email');
      const code = (page) => page.getByLabel('6-digit code');
      const send = (page) => page.getByRole('button', { name: 'Email me a code' });
      const says = (page, text) => page.getByText(text).waitFor();

      /** Goes to the page, types the email and waits for the code step. */
      const toCode = async (page, address = EMAIL, url = '/sign-in') => {
        await page.goto(url);
        await email(page).fill(address);
        await send(page).click();
        await code(page).waitFor();
      };
      const focused = (page) => page.evaluate(() => document.activeElement?.id ?? '');
      /** Leaves the tab and comes back, past the five seconds Better Auth waits between reads. */
      const leaveAndReturn = async (page) => {
        const set = (state) =>
          page.evaluate((value) => {
            Object.defineProperty(document, 'visibilityState', {
              configurable: true,
              get: () => value,
            });
            document.dispatchEvent(new Event('visibilitychange'));
          }, state);
        await set('hidden');
        await page.waitForTimeout(5500);
        const reads = page.waitForRequest((r) => r.url().includes('/get-session'));
        await set('visible');
        await reads;
        await page.waitForTimeout(400);
      };

      as(
        'closed: someone added signs in by code and lands on the home page',
        known,
        async (page) => {
          await page.goto('/sign-in');
          await says(page, 'Only people who have been added can sign in.');
          assert.equal(await page.title(), 'Sign in');
          await email(page).fill(` ${EMAIL}`);
          await send(page).click();
          await says(page, `If you can sign in with ${EMAIL}, a 6\u2011digit code is on its way.`);
          assert.equal(await focused(page), 'sign-in-code', 'the code field is ready to type in');
          await code(page).pressSequentially(neon.code);
          await says(page, `${EMAIL} (Sam)`);
          assert.equal(new URL(page.url()).pathname, '/');
          const left = await page.evaluate(() =>
            [...Object.keys(localStorage), ...Object.keys(sessionStorage)].filter((k) =>
              k.startsWith('sign-in:'),
            ),
          );
          assert.deepEqual(left, [], 'nothing of the sign-in is left behind');
        },
      );

      as(
        'closed: the page looks the same for an address with an account and one without',
        () => {},
        async (page, context) => {
          const walk = async () => {
            const seen = [];
            const look = async () => seen.push(await page.locator('main').innerText());
            await context.clearCookies();
            await page.goto('/sign-in');
            await page.evaluate(() => {
              localStorage.clear();
              sessionStorage.clear();
            });
            await toCode(page);
            await says(page, 'If you can sign in with');
            await look();

            for (const [i, wrong] of ['111111', '222222', '333333'].entries()) {
              await code(page).fill(wrong);
              await says(
                page,
                ['2 tries left', '1 try left', 'That code was tried too many times'][i],
              );
              await look();
            }

            // The seconds of the wait are the clock's, not the address's.
            return seen.map((text) => text.replace(/code in \d+ s/, 'code in N s'));
          };
          const without = await walk();
          known(neon);
          assert.deepEqual(await walk(), without);
        },
      );

      as(
        'open: someone new makes an account with a code, gives a name, and the page never says who to ask',
        open,
        async (page) => {
          await page.goto('/sign-in');
          await page.getByRole('heading', { name: 'Sign in or sign up' }).waitFor();
          assert.equal(await page.getByText('have been added').count(), 0);
          await email(page).fill('new@example.com');
          await email(page).press('Enter');
          await says(page, 'We sent a 6\u2011digit code to new@example.com.');
          await code(page).fill(neon.code);
          await page.getByRole('heading', { name: 'What’s your name?' }).waitFor();
          assert.equal(await focused(page), 'sign-in-name');
          await page.getByLabel('Name (optional)').fill('Ada Lane');
          await page.getByRole('button', { name: 'Continue' }).click();
          await says(page, 'new@example.com (Ada Lane)');
        },
      );

      as('open: the name can be skipped', open, async (page) => {
        await toCode(page, 'new@example.com');
        await code(page).fill(neon.code);
        await page.getByRole('button', { name: 'Skip' }).click();
        await says(page, 'new@example.com (no name)');
        assert.equal(neon.count('update-user'), 0);

        // Asked once: at the next sign-in, a day later here, they go straight on.
        await page.getByRole('button', { name: 'Sign out' }).click();
        await says(page, 'signed out');
        neon.accounts.get('new@example.com').createdAt = new Date(
          Date.now() - 86_400_000,
        ).toISOString();
        await toCode(page, 'new@example.com');
        await page.evaluate(() => {
          new MutationObserver(() => {
            if (document.getElementById('sign-in-name')) {
              sessionStorage.setItem('check-asked-again', '1');
            }
          }).observe(document, { childList: true, subtree: true });
        });
        await code(page).fill(neon.code);
        await says(page, 'new@example.com (no name)');
        assert.equal(await page.evaluate(() => sessionStorage.getItem('check-asked-again')), null);
      });

      as(
        'the code step and the digits typed outlast leaving the tab, a reload and a new tab',
        known,
        async (page, context) => {
          await toCode(page);
          await code(page).pressSequentially('482');
          await page.evaluate(() => {
            globalThis.checkField = document.getElementById('sign-in-code');
          });
          await leaveAndReturn(page);
          assert.equal(
            await page.evaluate(() => globalThis.checkField.isConnected),
            true,
            'the same field, never taken off the page',
          );
          assert.equal(await code(page).inputValue(), '482');

          await page.reload();
          await code(page).waitFor();
          assert.equal(await code(page).inputValue(), '482');

          const tab = await context.newPage();
          await tab.goto('/sign-in');
          await code(tab).waitFor();
          assert.equal(await code(tab).inputValue(), '');
          await tab.close();

          await code(page).press('End');
          await code(page).pressSequentially('913');
          await says(page, `${EMAIL} (Sam)`);
        },
      );

      as('a code pasted in its sentence signs in', known, async (page) => {
        await toCode(page);
        await code(page).pressSequentially('48');
        await page.evaluate((text) => {
          const data = new DataTransfer();
          data.setData('text/plain', text);
          const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
          Object.defineProperty(event, 'clipboardData', { value: data });
          document.getElementById('sign-in-code').dispatchEvent(event);
        }, `Your code is ${neon.code}. It works for 5 minutes.`);
        await says(page, `${EMAIL} (Sam)`);
        assert.equal(neon.count('sign-in/email-otp'), 1);
      });

      as('a wrong code is said aloud and selected, ready to type over', known, async (page) => {
        await toCode(page);
        await code(page).fill('111111');
        const alert = page.getByRole('alert');
        await alert.waitFor();
        assert.match(await alert.innerText(), /didn’t work.*2 tries left/);
        assert.equal(await focused(page), 'sign-in-code');
        assert.equal(await code(page).getAttribute('aria-invalid'), 'true');
        const described = (await code(page).getAttribute('aria-describedby')).split(' ');
        const read = await page.evaluate(
          (ids) => ids.map((id) => document.getElementById(id)?.innerText ?? null),
          described,
        );
        assert.ok(!read.includes(null), 'every description is on the page');
        assert.ok(read.some((text) => text.includes('didn’t work')));
        await page.keyboard.type(neon.code);
        await says(page, `${EMAIL} (Sam)`);
      });

      as('three wrong codes, then a new one is the only way on', known, async (page) => {
        await page.clock.install();
        await toCode(page);

        for (const [wrong, said] of [
          ['111111', '2 tries left'],
          ['222222', '1 try left'],
          ['333333', 'tried too many times'],
        ]) {
          await code(page).fill(wrong);
          await says(page, said);
        }

        assert.equal(await page.getByRole('button', { name: 'Sign in' }).count(), 0);
        await page.clock.runFor(31_000);
        await page.getByRole('button', { name: 'Send a new code', exact: true }).click();
        await says(page, 'a new code is on its way');
        assert.equal(await code(page).inputValue(), '');
        assert.equal(await focused(page), 'sign-in-code');
        await code(page).fill(neon.code);
        await page.clock.runFor(1000);
        await says(page, `${EMAIL} (Sam)`);
      });

      as(
        'a new code waits 30 seconds, and an old one runs out at 5 minutes',
        known,
        async (page) => {
          await page.clock.install();
          await toCode(page);
          const again = page.getByRole('button', { name: /Send a new code/ });
          await page.clock.runFor(1000);
          assert.match(await again.innerText(), /in \d+ s/);
          assert.equal(await again.getAttribute('aria-disabled'), 'true');
          await again.click({ force: true });
          assert.equal(neon.count('email-otp/send-verification-otp'), 1);
          await page.clock.runFor(30_000);
          assert.equal(await again.innerText(), 'Send a new code');
          await page.clock.runFor(4 * 60_000 + 30_000);
          await says(page, 'That code has run out.');
          assert.equal(await page.getByRole('button', { name: 'Sign in' }).count(), 0);
          await again.click();
          await says(page, 'a new code is on its way');
          assert.equal(await page.getByText('run out').count(), 0);
        },
      );

      as(
        'too many codes asked for, and a lost connection, are said',
        known,
        async (page, context) => {
          await page.goto('/sign-in');
          neon.instead.set('email-otp/send-verification-otp', {
            status: 429,
            body: { message: 'Too many requests. Please try again later.' },
          });
          await email(page).fill(EMAIL);
          await send(page).click();
          await says(page, 'Too many tries in a short time.');
          assert.equal(await email(page).inputValue(), EMAIL);
          await context.setOffline(true);
          await send(page).click();
          await says(page, 'We couldn’t connect.');
          await context.setOffline(false);
          await send(page).click();
          await code(page).waitFor();
        },
      );

      as('the wrong address can be put right', known, async (page) => {
        await toCode(page, 'sma@example.com');
        await page.getByRole('button', { name: 'Use a different email' }).click();
        assert.equal(await email(page).inputValue(), 'sma@example.com');
        assert.equal(await focused(page), 'sign-in-email');
        await page.reload();
        await email(page).waitFor();
        await email(page).fill('not an address');
        await send(page).click();
        await says(page, 'doesn’t look like an email address');
        assert.equal(neon.count('email-otp/send-verification-otp'), 1);
      });

      as(
        'a page for signed-in people sends to it and gets the person back; signed in, it is skipped',
        known,
        async (page) => {
          await page.goto('/bookings');
          await email(page).waitFor();
          await email(page).fill(EMAIL);
          await send(page).click();
          await code(page).fill(neon.code);
          await page.getByRole('heading', { name: `Bookings of ${EMAIL}` }).waitFor();
          assert.equal(new URL(page.url()).search, '?day=2');

          // The form never shows on the way through, not even in the server's own page.
          const html = await (await page.context().request.get('/sign-in')).text();
          assert.ok(
            !html.includes('sign-in-email'),
            'the server sends no form to a signed-in person',
          );
          await page.addInitScript(() => {
            new MutationObserver(() => {
              if (document.getElementById('sign-in-email')) {
                sessionStorage.setItem('check-saw-form', '1');
              }
            }).observe(document, { childList: true, subtree: true });
          });
          await page.goto('/sign-in?next=/bookings');
          await page.getByRole('heading', { name: 'Bookings of' }).waitFor();
          assert.equal(await page.evaluate(() => sessionStorage.getItem('check-saw-form')), null);

          for (const next of ['https://example.org/', '//example.org/', '/\\example.org']) {
            await page.goto(`/sign-in?next=${encodeURIComponent(next)}`);
            await page.getByRole('heading', { name: 'Home' }).waitFor();
            assert.equal(new URL(page.url()).origin, app.base);
          }

          await page.getByRole('button', { name: 'Sign out' }).click();
          await says(page, 'signed out');
          await page.goto('/sign-in');
          await email(page).waitFor();
        },
      );

      as('a stale cookie shows the form', known, async (page, context) => {
        await context.addCookies([
          { name: TOKEN_COOKIE, value: 'gone', url: app.base, secure: true, httpOnly: true },
        ]);
        await toCode(page);
      });

      as('a browser that keeps no cookie is told so', known, async (page) => {
        neon.keepsCookie = false;
        await toCode(page);
        await code(page).fill(neon.code);
        await says(page, 'One moment…');
        await says(page, 'Your browser didn’t keep you signed in.');
        assert.equal(await email(page).inputValue(), EMAIL);
      });

      as(
        'a new person whose browser keeps no cookie is never told they are in',
        (n) => {
          n.signUp = 'open';
          n.keepsCookie = false;
        },
        async (page) => {
          await toCode(page, 'new@example.com');
          await page.evaluate(() => {
            new MutationObserver(() => {
              if (/You’re in/.test(document.body.innerText)) {
                globalThis.checkToldIn = true;
              }
            }).observe(document, { childList: true, subtree: true });
          });
          await code(page).fill(neon.code);
          await says(page, 'Your browser didn’t keep you signed in.');
          assert.equal(await email(page).inputValue(), 'new@example.com');
          assert.equal(await page.evaluate(() => globalThis.checkToldIn), undefined);
        },
      );

      as(
        'after a right code, a slow or lost connection is never blamed on cookies, and the page goes on by itself',
        known,
        async (page) => {
          const blamed = () => page.getByText('Allow cookies').count();
          await toCode(page);
          let release;
          const held = new Promise((resolve) => (release = resolve));
          await page.route('**/api/auth/get-session*', async (route) => {
            await held;
            await route.continue().catch(() => {});
          });
          await code(page).fill(neon.code);
          await says(page, 'One moment…');
          await page.waitForTimeout(10_000);
          assert.equal(await blamed(), 0);
          assert.equal(await email(page).count(), 0, 'the form is not back');
          release();
          await says(page, `${EMAIL} (Sam)`);

          await page.unroute('**/api/auth/get-session*');
          await page.getByRole('button', { name: 'Sign out' }).click();
          await says(page, 'signed out');
          await toCode(page);
          await page.route('**/api/auth/get-session*', (route) => route.abort());
          await code(page).fill(neon.code);
          await says(page, 'We couldn’t finish signing you in yet.');
          await page.waitForTimeout(9_000);
          assert.equal(await blamed(), 0);
          assert.equal(await email(page).count(), 0, 'nobody is told to ask for another code');
          await page.unroute('**/api/auth/get-session*');
          await says(page, `${EMAIL} (Sam)`);
        },
      );

      as(
        'after a right code, a first read of the session that is never answered is given up, and a new one signs the person in',
        known,
        async (page) => {
          await page.clock.install();
          await toCode(page);
          let reads = 0;
          await page.route('**/api/auth/get-session*', (route) => {
            reads += 1;

            return reads === 1 ? undefined : route.continue();
          });
          await code(page).fill(neon.code);
          await says(page, 'One moment…');
          await page.waitForTimeout(500);
          assert.equal(reads, 1);
          await page.clock.runFor(21_000);
          await says(page, 'We couldn’t finish signing you in yet.');
          assert.equal(await email(page).count(), 0, 'the form is not back');
          await page.clock.runFor(4_000);
          await says(page, `${EMAIL} (Sam)`);
          assert.ok(reads > 1, 'it was sent again, with no reload');
        },
      );

      as(
        'sign-up closed after the page was opened: a stranger is not told a code was sent',
        open,
        async (page) => {
          await page.goto('/sign-in');
          await page.getByRole('heading', { name: 'Sign in or sign up' }).waitFor();
          neon.signUp = 'closed';
          await email(page).fill('new@example.com');
          await send(page).click();
          await says(page, 'If you can sign in with new@example.com');
          await says(page, 'ask the person who runs this app if you’ve been added');
          assert.equal(await page.getByText('We sent').count(), 0);
          assert.equal(neon.codes.size, 0);
          await page.getByRole('button', { name: 'Use a different email' }).click();
          await says(page, 'Only people who have been added can sign in.');
        },
      );

      as(
        'a send and a check that are never answered can each be tried again, and the new one is sent',
        known,
        async (page) => {
          await page.clock.install();
          await page.goto('/sign-in');
          const tries = { send: 0, check: 0 };
          const firstUnanswered = (what, url) =>
            page.route(url, (route) => {
              tries[what] += 1;

              return tries[what] === 1 ? undefined : route.continue();
            });
          await firstUnanswered('send', '**/api/auth/email-otp/send-verification-otp');
          await firstUnanswered('check', '**/api/auth/sign-in/email-otp');

          await email(page).fill(EMAIL);
          await send(page).click();
          await page.getByRole('button', { name: 'Sending…' }).waitFor();
          await page.waitForTimeout(500);
          await page.clock.runFor(21_000);
          await says(page, 'We couldn’t connect.');
          await send(page).click();
          await code(page).waitFor();
          assert.equal(tries.send, 2);

          await code(page).fill(neon.code);
          await page.getByRole('button', { name: 'Checking…' }).waitFor();
          await page.waitForTimeout(500);
          await page.clock.runFor(21_000);
          await says(page, 'We couldn’t connect.');
          await page.getByRole('button', { name: 'Sign in' }).click();
          await page.clock.runFor(1_000);
          await says(page, `${EMAIL} (Sam)`);
          assert.equal(tries.check, 2);
        },
      );

      as('a check that is never answered lets the person go on', known, async (page) => {
        await page.clock.install();
        await toCode(page);
        await page.route('**/api/auth/sign-in/email-otp', () => {});
        await code(page).fill(neon.code);
        const other = page.getByRole('button', { name: 'Use a different email' });
        await page.getByRole('button', { name: 'Checking…' }).waitFor();
        assert.equal(await other.getAttribute('aria-disabled'), 'true', 'it says it can’t be used');
        await page.clock.runFor(21_000);
        await says(page, 'We couldn’t connect.');
        assert.equal(await code(page).inputValue(), neon.code);
        assert.equal(await other.getAttribute('aria-disabled'), null);
        await other.click();
        await email(page).waitFor();
      });

      as('the keyboard alone is enough, in the order of the page', known, async (page) => {
        await page.clock.install();
        await page.goto('/sign-in');
        await send(page).waitFor();
        await page.waitForFunction(() => !document.querySelector('button[type=submit]').disabled);
        await email(page).focus();
        await page.keyboard.type(EMAIL);
        await page.keyboard.press('Enter');
        await code(page).waitFor();
        await page.waitForFunction(() => document.activeElement?.id === 'sign-in-code');
        const order = await page.evaluate(() =>
          [...document.querySelectorAll('main input, main button')].map((el) => ({
            what: el.id || el.innerText,
            stop: el.tabIndex === 0 && !el.disabled,
          })),
        );
        assert.deepEqual(
          order.map((o) => o.stop),
          [true, true, true, true],
          JSON.stringify(order),
        );
        assert.equal(order[0].what, 'sign-in-code');
        await page.clock.runFor(31_000);
        const again = page.getByRole('button', { name: 'Send a new code', exact: true });
        await again.focus();
        await page.keyboard.press('Enter');
        await says(page, 'a new code is on its way');
        await page.waitForFunction(() => document.activeElement?.id === 'sign-in-code');
        await page.keyboard.type(neon.code);
        await page.clock.runFor(1000);
        await says(page, `${EMAIL} (Sam)`);
      });

      as(
        'a phone gets the right keyboards, no zoom and nothing off the side',
        open,
        async (page) => {
          await page.goto('/sign-in');
          assert.equal(await email(page).getAttribute('type'), 'email');
          assert.equal(await email(page).getAttribute('autocomplete'), 'email');
          await email(page).fill('a.very.long.address.that.goes.on.and.on@subdomain.example.com');
          await send(page).click();
          await code(page).waitFor();
          assert.equal(await code(page).getAttribute('inputmode'), 'numeric');
          assert.equal(await code(page).getAttribute('autocomplete'), 'one-time-code');
          const facts = await page.evaluate(() => ({
            wide: document.documentElement.scrollWidth,
            view: document.documentElement.clientWidth,
            type: parseFloat(getComputedStyle(document.getElementById('sign-in-code')).fontSize),
            low: [...document.querySelectorAll('main button, main input')].filter(
              (el) => el.getBoundingClientRect().height < 40,
            ).length,
          }));
          assert.ok(facts.wide <= facts.view, JSON.stringify(facts));
          assert.ok(facts.type >= 16, 'an iPhone zooms in on smaller type');
          assert.equal(facts.low, 0, 'every control is easy to tap');
          await page.getByRole('button', { name: 'Use a different email' }).click();
          await page.goto('/check-password');
          await page.getByRole('button', { name: 'Use a password instead' }).click();
          for (const id of ['sign-in-email', 'sign-in-password']) {
            const size = await page.evaluate(
              (field) => parseFloat(getComputedStyle(document.getElementById(field)).fontSize),
              id,
            );
            assert.ok(size >= 16, id);
          }
        },
        { viewport: { width: 320, height: 640 } },
      );

      as(
        'an email typed before the page’s script has run is kept, and nothing is sent by the browser itself',
        known,
        async (page) => {
          let release;
          const held = new Promise((resolve) => (release = resolve));
          await page.route('**/assets/*.js', async (route) => {
            await held;
            await route.continue();
          });
          await page.goto('/sign-in', { waitUntil: 'commit' });
          await email(page).fill(EMAIL);
          await email(page).press('Enter');
          assert.equal(new URL(page.url()).search, '');
          release();
          await page.waitForFunction(() => !document.querySelector('button[type=submit]').disabled);
          assert.equal(await email(page).inputValue(), EMAIL);
          await send(page).click();
          await code(page).waitFor();
        },
      );

      as(
        'when the server can’t tell, the words hold either way and follow once it can',
        (n) => {
          n.signUp = 'open';
          n.instead.set('sign-up/email', { status: 429, body: { message: 'Too many requests.' } });
        },
        async (page) => {
          await page.goto('/sign-in');
          await says(page, 'New here and no code comes?');
          await page.getByRole('heading', { name: 'Sign in or sign up' }).waitFor();
        },
      );

      // On a phone the page is left for the mail app just then, and the request is lost with it.
      for (const at of ['email', 'code']) {
        as(
          `asking the server again and losing the request leaves the ${at} step as it is`,
          known,
          async (page) => {
            // Every read of the setting is refused, and every request the page makes to ask again is lost.
            neon.signUpUnread = true;
            const lost = [];

            for (const again of ['**/sign-in.data*', '**/api/auth/sign-up-setting*']) {
              await page.route(again, (route) => {
                lost.push(route.request().url());

                return route.abort();
              });
            }

            await page.goto('/sign-in');
            await says(page, 'New here and no code comes?');
            const id = `sign-in-${at}`;

            if (at === 'code') {
              await email(page).fill(EMAIL);
              await send(page).click();
              await code(page).pressSequentially('482');
            } else {
              await email(page).fill('sa');
            }

            await page.evaluate((field) => {
              globalThis.checkField = document.getElementById(field);
            }, id);
            await page.waitForTimeout(7_000);
            assert.ok(lost.length > 0, 'the page asked again');
            assert.equal(await page.evaluate(() => globalThis.checkField.isConnected), true);
            assert.equal(await page.locator(`#${id}`).inputValue(), at === 'code' ? '482' : 'sa');
            assert.equal(await page.getByText('Something went wrong').count(), 0);
          },
        );
      }

      as(
        'the status line is there for a screen reader before it has anything to say',
        known,
        async (page) => {
          await page.clock.install();
          await toCode(page);
          const line = page.locator('main form p[role=status]');
          const facts = () =>
            line.evaluate((el) => {
              const same = globalThis.checkLine === undefined || globalThis.checkLine === el;
              globalThis.checkLine = el;

              return { display: getComputedStyle(el).display, text: el.textContent, same };
            });
          assert.deepEqual(await facts(), { display: 'block', text: '', same: true });
          await page.clock.runFor(31_000);
          await page.getByRole('button', { name: 'Send a new code', exact: true }).click();
          await says(page, 'a new code is on its way');
          const after = await facts();
          assert.equal(after.same, true, 'the same line, now with words');
          assert.ok((await line.boundingBox()).height > 10, 'and it shows');
        },
      );

      as(
        'with passwords on, a person picks either; without, the page shows none',
        (n) =>
          n.accounts.set(EMAIL, {
            id: 'user-1',
            email: EMAIL,
            name: 'Sam',
            password: 'correct horse',
          }),
        async (page) => {
          await page.goto('/sign-in');
          await send(page).waitFor();
          assert.equal(await page.getByText('password').count(), 0);
          await page.goto('/check-password');
          await email(page).fill(EMAIL);
          await page.getByRole('button', { name: 'Use a password instead' }).click();
          assert.equal(await email(page).inputValue(), EMAIL);
          assert.equal(await focused(page), 'sign-in-password');
          await page.getByLabel('Password').fill('wrong');
          await page.keyboard.press('Enter');
          await says(page, 'That email and password don’t match.');
          await page.getByLabel('Password').fill('correct horse');
          await page.keyboard.press('Enter');
          await says(page, `${EMAIL} (Sam)`);
        },
      );
    });
  }
});
