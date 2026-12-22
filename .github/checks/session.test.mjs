// What useAuthSession() reports while the browser reads the session again, on the installed auth packages.
//
//   node --test '.github/checks/*.test.mjs'
//
// `.github/` is the template repository's own: WebDIY leaves it out of every project made from the template.
//
// Better Auth reads the session again each time the page comes back into view, and while signed out it marks that
// read pending (better-auth issue #12074). An app that shows a placeholder while pending would unmount its sign-in
// form on every return to the tab, losing the step and the code typed so far. src/lib/neon-auth.ts keeps a signed-out
// answer during such a read, and only then: every other read, the one after a sign-in included, stays pending, so a
// guarded page waits for the new session. The check runs the module's own session reader on the real Better Auth client, in this Node process,
// with a browser's window, document and fetch stood in.
//
// The last test is a session read that is never answered: refreshAuthSession() gives it up, and the next read is sent.
//
// The first test also pins Better Auth's own behaviour: once the installed better-auth no longer marks such a read
// pending (better-auth PR #12778), it fails, and src/lib/neon-auth.ts's settledSession can go.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const ORIGIN = 'http://check.example';
const USER = {
  id: 'check-user',
  email: 'person@check.example',
  name: 'Check Person',
  emailVerified: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const SESSION = {
  id: 'check-session',
  userId: USER.id,
  token: 'check-token',
  expiresAt: '2099-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

/** Requests the stood-in server has been sent and not answered yet, by path. */
const waiting = [];
const sent = [];
let dir;
let auth;

function standInBrowser() {
  const window = new EventTarget();
  const document = new EventTarget();
  // What a UI library imported with the auth client touches when it loads: it adds its styles to the head.
  const element = () => ({ style: {}, appendChild() {}, setAttribute() {} });
  document.head = element();
  document.createElement = element;
  document.createTextNode = () => ({});
  document.getElementsByTagName = (name) => (name === 'head' ? [document.head] : []);
  let visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { get: () => visibility });
  Object.defineProperty(document, 'hidden', { get: () => visibility === 'hidden' });
  window.location = new URL(`${ORIGIN}/`);
  globalThis.window = window;
  globalThis.document = document;
  globalThis.location = window.location;
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true });
  globalThis.fetch = async (input, init) => {
    init?.signal?.throwIfAborted();
    const request = new Request(input, init);
    const route = new URL(request.url).pathname;
    sent.push(`${request.method} ${route}`);

    return new Promise((resolve, reject) => {
      const one = { route, resolve };
      waiting.push(one);
      init?.signal?.addEventListener('abort', () => {
        waiting.splice(waiting.indexOf(one), 1);
        reject(init.signal.reason);
      });
    });
  };

  return {
    leave() {
      visibility = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    },
    comeBack() {
      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    },
    backOnline() {
      window.dispatchEvent(new Event('online'));
    },
  };
}

// Better Auth reads again on a return at most once in five seconds, by Date.now(): the check moves that clock on
// instead of waiting.
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;

function pastReturnLimit() {
  ahead += 6000;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, ok, ms = 3000) {
  const end = Date.now() + ms;

  while (!ok()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Answers the oldest unanswered request to `route` with `body` as JSON. */
async function answer(route, body) {
  await until(`a request to ${route}`, () => waiting.some((w) => w.route === route));
  const i = waiting.findIndex((w) => w.route === route);
  const [{ resolve }] = waiting.splice(i, 1);
  resolve(Response.json(body));
}

/** src/lib/neon-auth.ts, compiled, with its own session reader exported for the check. */
async function loadNeonAuth() {
  const { default: ts } = await import(
    pathToFileURL(path.join(ROOT, 'node_modules/typescript/lib/typescript.js')).href
  );
  const source = fs
    .readFileSync(path.join(ROOT, 'src/lib/neon-auth.ts'), 'utf8')
    .replaceAll('import.meta.env', `({ VITE_NEON_AUTH_URL: '${ORIGIN}/neon-auth' })`);
  const out = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-check-')));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  const file = path.join(dir, 'neon-auth.mjs');
  fs.writeFileSync(
    file,
    `${out.outputText}\nexport { readSession as checkReadSession, subscribeToSession as checkSubscribe };\n`,
  );

  return import(pathToFileURL(file).href);
}

describe('the session while the browser reads it again', () => {
  let browser;
  let stop;

  before(async () => {
    browser = standInBrowser();
    auth = await loadNeonAuth();
    stop = auth.checkSubscribe(() => {});
  });

  after(() => {
    stop?.();

    // A read still waiting would keep this process running.
    for (const { resolve } of waiting.splice(0)) {
      resolve(Response.json(null));
    }

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('first load: pending until the first answer, a return before it included', async () => {
    const first = auth.checkReadSession();
    assert.equal(first.isPending, true, 'pending before the first answer');
    await until('the first read', () => waiting.some((w) => w.route === '/api/auth/get-session'));
    const client = await auth.getAuthClient();
    browser.leave();
    browser.comeBack();
    await sleep(30);
    assert.equal(
      auth.checkReadSession().isPending,
      true,
      'still pending: there is no answer to keep yet',
    );
    assert.equal(auth.checkReadSession(), client.$store.atoms.session.get());

    while (waiting.some((w) => w.route === '/api/auth/get-session')) {
      await answer('/api/auth/get-session', null);
      await sleep(5);
    }
    await until(
      'the first answer',
      () => !client.$store.atoms.session.get().isRefetching && !auth.checkReadSession().isPending,
    );
    assert.equal(auth.checkReadSession().data, null, 'signed out');
  });

  test('signed out: a read on coming back to the page keeps that answer', async () => {
    const client = await auth.getAuthClient();
    const first = auth.checkReadSession();
    assert.equal(first.isPending, false);
    assert.equal(first.data, null);

    pastReturnLimit();
    browser.leave();
    browser.comeBack();
    await until('the read on coming back', () =>
      waiting.some((w) => w.route === '/api/auth/get-session'),
    );
    await until(
      'the store to start that read',
      () => client.$store.atoms.session.get().isRefetching,
    );

    assert.equal(
      client.$store.atoms.session.get().isPending,
      true,
      'Better Auth marks a signed-out read pending again (better-auth #12074). If it no longer does, the installed ' +
        'better-auth carries the fix (PR #12778): remove settledSession from src/lib/neon-auth.ts and this test.',
    );
    assert.equal(
      auth.checkReadSession(),
      first,
      'the last answer, the same object, while the read is under way',
    );
    // React reads the snapshot more than once per change: a second read of the same pending value gives the same answer.
    assert.equal(auth.checkReadSession(), first, 'the same answer when it is read again');

    await answer('/api/auth/get-session', null);
    await until('the read to end', () => !client.$store.atoms.session.get().isRefetching);
    assert.equal(auth.checkReadSession().isPending, false);
    assert.equal(auth.checkReadSession().data, null);
  });

  test('a sign-in just after a read on coming back: the read after it stays pending until the new session', async () => {
    const client = await auth.getAuthClient();
    const signingIn = client.signIn.emailOtp({ email: USER.email, otp: '123456' });
    await answer('/api/auth/sign-in/email-otp', { token: SESSION.token, user: USER });
    await signingIn;
    await until('the read after the sign-in', () => client.$store.atoms.session.get().isRefetching);
    assert.equal(
      auth.checkReadSession().isPending,
      true,
      'pending: a guarded page waits for the new session',
    );
    assert.equal(auth.checkReadSession().data, null);

    await answer('/api/auth/get-session', { session: SESSION, user: USER });
    await until('the new session', () => auth.checkReadSession().data !== null);
    assert.equal(auth.checkReadSession().isPending, false);
    assert.equal(auth.checkReadSession().data.user.id, USER.id);
  });

  test('signed in: a read on coming back keeps the session, as Better Auth itself does', async () => {
    const client = await auth.getAuthClient();
    const seen = [];
    const unlisten = client.$store.atoms.session.listen((value) => {
      const read = auth.checkReadSession();
      seen.push({
        refetching: value.isRefetching,
        pending: read.isPending,
        user: read.data?.user.id,
      });
    });
    pastReturnLimit();
    browser.leave();
    browser.comeBack();
    await until(
      'the read on coming back to end',
      () => seen.some((s) => s.refetching) && !client.$store.atoms.session.get().isRefetching,
    );
    unlisten();

    assert.deepEqual(
      seen.filter((s) => s.pending || s.user !== USER.id),
      [],
      'signed in throughout, never pending',
    );
    assert.equal(auth.checkReadSession().data.user.id, USER.id);
  });

  test('after a sign-out nobody read, a return never brings the signed-in answer back', async () => {
    const client = await auth.getAuthClient();
    assert.equal(auth.checkReadSession().data.user.id, USER.id);
    const signingOut = client.signOut();
    await answer('/api/auth/sign-out', { success: true });
    await signingOut;
    await answer('/api/auth/get-session', null);
    await until(
      'the store to read the sign-out',
      () =>
        client.$store.atoms.session.get().data === null &&
        !client.$store.atoms.session.get().isRefetching,
    );

    pastReturnLimit();
    browser.leave();
    browser.comeBack();
    await until('the read on coming back', () => client.$store.atoms.session.get().isRefetching);
    assert.equal(auth.checkReadSession().data, null, 'signed out, as the store says');

    await answer('/api/auth/get-session', null);
    await until('the read to end', () => !client.$store.atoms.session.get().isRefetching);
    assert.equal(auth.checkReadSession().isPending, false);
    assert.equal(auth.checkReadSession().data, null);
  });

  test('a return that starts no read (within five seconds of the last) marks none: a sign-in just after it stays pending', async () => {
    const client = await auth.getAuthClient();
    browser.leave();
    browser.comeBack();
    await sleep(20);
    assert.equal(waiting.length, 0, 'Better Auth starts no read on this return');

    const signingIn = client.signIn.emailOtp({ email: USER.email, otp: '123456' });
    await answer('/api/auth/sign-in/email-otp', { token: SESSION.token, user: USER });
    await signingIn;
    await until('the read after the sign-in', () => client.$store.atoms.session.get().isRefetching);
    assert.equal(
      auth.checkReadSession().isPending,
      true,
      'pending: a guarded page waits for the new session',
    );

    await answer('/api/auth/get-session', { session: SESSION, user: USER });
    await until('the new session', () => auth.checkReadSession().data !== null);

    const signingOut = client.signOut();
    await answer('/api/auth/sign-out', { success: true });
    await signingOut;
    await answer('/api/auth/get-session', null);
    await until(
      'signed out',
      () => auth.checkReadSession().data === null && !auth.checkReadSession().isPending,
    );
  });

  test('signed out: a read when the network comes back keeps that answer', async () => {
    const client = await auth.getAuthClient();
    const last = auth.checkReadSession();
    assert.equal(last.data, null);

    pastReturnLimit();
    browser.backOnline();
    await until(
      'the read on coming back online',
      () => client.$store.atoms.session.get().isRefetching,
    );
    assert.equal(client.$store.atoms.session.get().isPending, true);
    assert.equal(auth.checkReadSession(), last, 'the last answer while the read is under way');

    await answer('/api/auth/get-session', null);
    await until('the read to end', () => !client.$store.atoms.session.get().isRefetching);
    assert.equal(auth.checkReadSession().isPending, false);
    assert.equal(auth.checkReadSession().data, null);
  });
  test('a sign-in while a read on coming back is under way: the read after it stays pending', async () => {
    const client = await auth.getAuthClient();
    const last = auth.checkReadSession();
    assert.equal(last.data, null);

    pastReturnLimit();
    browser.leave();
    browser.comeBack();
    await until('the read on coming back', () => client.$store.atoms.session.get().isRefetching);
    assert.equal(auth.checkReadSession(), last, 'the last answer while the read is under way');

    const signingIn = client.signIn.emailOtp({ email: USER.email, otp: '123456' });
    await answer('/api/auth/sign-in/email-otp', { token: SESSION.token, user: USER });
    await signingIn;
    // Neon Auth's client sends no second request while one is under way: the read after the sign-in waits on it.
    await until('the read after the sign-in', () => auth.checkReadSession() !== last);
    assert.equal(
      auth.checkReadSession().isPending,
      true,
      'pending: a guarded page waits for the new session',
    );

    await answer('/api/auth/get-session', { session: SESSION, user: USER });
    await until('the new session', () => auth.checkReadSession().data !== null);
    assert.equal(auth.checkReadSession().data.user.id, USER.id);
  });

  test(
    'a read that is never answered is given up, and the next one is a request of its own',
    { timeout: 10_000 },
    async () => {
      const client = await auth.getAuthClient();
      const reads = () => sent.filter((s) => s === 'GET /api/auth/get-session').length;
      const signingOut = client.signOut();
      await answer('/api/auth/sign-out', { success: true });
      await signingOut;
      await answer('/api/auth/get-session', null);
      await until(
        'signed out',
        () => auth.checkReadSession().data === null && !auth.checkReadSession().isPending,
      );

      const before = reads();
      const signingIn = client.signIn.emailOtp({ email: USER.email, otp: '123456' });
      await answer('/api/auth/sign-in/email-otp', { token: SESSION.token, user: USER });
      await signingIn;
      await until('the read after the sign-in', () => reads() === before + 1);

      // The client joins the page's own read to that one, so both wait for an answer that never comes.
      const lost = await auth.refreshAuthSession(150);
      assert.equal(reads(), before + 1, 'one request, never answered');
      assert.equal(lost.data, null);
      assert.ok(lost.error, 'said as not read, never as signed out');

      const next = auth.refreshAuthSession(5_000);
      await until('a request of its own', () => reads() === before + 2);
      await answer('/api/auth/get-session', { session: SESSION, user: USER });
      assert.equal((await next).data.user.id, USER.id);
      assert.equal(auth.checkReadSession().data.user.id, USER.id, 'every page sees it');

      // Signed in, a read that is never answered takes nobody's session away.
      ahead += 120_000; // Past the minute the client answers from what it last read.
      void auth.refreshAuthSession(20);
      await until('the read while signed in', () => reads() === before + 3);
      await sleep(100);
      assert.equal(auth.checkReadSession().data.user.id, USER.id);
      await answer('/api/auth/get-session', { session: SESSION, user: USER });
    },
  );
});
