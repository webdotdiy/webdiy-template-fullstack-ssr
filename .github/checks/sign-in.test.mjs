// The sign-in page's rules: src/features/sign-in/sign-in-logic.ts and src/server/neon-auth/sign-up.ts.
//
//   node --test '.github/checks/*.test.mjs'
//
// `.github/` is the template repository's own: WebDIY leaves it out of every project made from the template.
//
// Each test drives the file's own steps (createSignIn) with a clock, a storage and an auth client stood in, so a rule
// broken there fails here: what is kept across a reload and a new tab, how long a code works, how many tries it has,
// when another may be asked for, and that nothing the page says tells whether an address has an account. The refusals
// are Neon Auth's, as the installed auth client throws them. sign-in-browser.test.mjs runs the page itself.
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const LOGIC = 'src/features/sign-in/sign-in-logic.ts';
const LOOK = 'src/features/sign-in/sign-in-look.tsx';
const MINUTE = 60_000;

let dir;
let ts;
let logic;

/** A template file, compiled into the check's folder with its `@/` imports stood in. */
async function load(rel, name, imports = {}) {
  const out = ts.transpileModule(fs.readFileSync(path.join(ROOT, rel), 'utf8'), {
    fileName: rel,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  let code = out.outputText.replaceAll('import.meta.env', 'globalThis.__signInCheckEnv');

  for (const [from, to] of Object.entries(imports)) {
    code = code.replaceAll(`'${from}'`, `'${to}'`);
  }

  const file = path.join(dir, name);
  fs.writeFileSync(file, code);

  return import(pathToFileURL(file).href);
}

before(async () => {
  ({ default: ts } = await import(
    pathToFileURL(path.join(ROOT, 'node_modules/typescript/lib/typescript.js')).href
  ));
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sign-in-check-')));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  fs.writeFileSync(
    path.join(dir, 'neon-auth.mjs'),
    'export const getAuthClient = async () => null;\nexport const refreshAuthSession = async () => ({ data: null });\nexport const useAuthSession = () => ({ data: null });\n',
  );
  logic = await load(LOGIC, 'sign-in-logic.mjs', { '@/lib/neon-auth': './neon-auth.mjs' });
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Neon Auth's refusals, in the auth client's shape (its error map keeps the message where it knows no code). */
const refused = (status, message, code = 'validation_failed') =>
  Object.assign(new Error(message), { status, code });
const WRONG = () => refused(400, 'Invalid OTP');
const EXPIRED = () => refused(400, 'OTP expired');
const USED_UP = () => refused(403, 'Too many attempts', 'feature_not_supported');
const LIMITED = () =>
  refused(429, 'Too many requests. Please try again later.', 'over_request_rate_limit');

function storage() {
  const kept = new Map();

  return {
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => void kept.set(key, String(value)),
    removeItem: (key) => void kept.delete(key),
    kept,
  };
}

/** A session as Neon Auth reads it, of an account made this long before it. */
const session = (name, accountAge = 30 * 24 * 60 * MINUTE) => {
  const at = Date.parse('2026-01-01T10:01:00Z');

  return {
    user: { name, createdAt: new Date(at - accountAge) },
    session: { createdAt: new Date(at).toISOString() },
  };
};

/** A read of the session that is never answered: the auth client gives it up when it is told to. */
const NEVER = Symbol('never answered');
const givenUp = (ms) =>
  new Promise((_, reject) => setTimeout(() => reject(new Error('given up')), ms));

/** A browser: one storage for every tab, a clock, and what Neon Auth and the app's server answer next. */
function browser({ asksName = false, signUp = 'closed' } = {}) {
  const everyTab = storage();
  const at = { now: Date.parse('2026-01-01T10:00:00Z') };
  const asked = [];
  const answers = [];
  /** What each read of the session gives, the last one from then on: a session, null, or an error thrown. */
  const reads = [session('Sam')];
  const setting = { signUp, asked: 0 };
  const call = (name) => async (body, options) => {
    asked.push([name, body]);
    // The auth client's own header: without it, an equal call still under way answers this one too.
    assert.equal(options?.headers['X-Force-Fetch'], 'true', `${name} is a request of its own`);
    const answer = answers.shift();

    if (answer instanceof Error) {
      throw answer;
    }

    return (await answer) ?? { data: {}, error: null };
  };
  const calls = {
    emailOtp: { sendVerificationOtp: call('send') },
    signIn: { emailOtp: call('code'), email: call('password') },
    updateUser: call('name'),
  };

  return {
    everyTab,
    at,
    asked,
    answers,
    reads,
    setting,
    /** Opens the page in a tab: a tab's own storage outlasts a reload. */
    open(thisTab = storage()) {
      const page = logic.createSignIn({
        calls: async () => calls,
        async session(giveUpMs) {
          const next = reads.length > 1 ? reads.shift() : reads[0];
          const answer = await (next === NEVER ? givenUp(giveUpMs) : next);

          if (answer instanceof Error) {
            throw answer;
          }

          return answer;
        },
        async signUp() {
          setting.asked += 1;

          if (setting.signUp instanceof Error) {
            throw setting.signUp;
          }

          return setting.signUp;
        },
        everyTab,
        thisTab,
        now: () => at.now,
      });
      page.askName(asksName);

      return page;
    },
  };
}

const EMAIL = 'sam@example.com';
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** The page on its code step. */
async function onCodeStep(b, tab) {
  const page = b.open(tab);
  await page.submit({ email: EMAIL });
  assert.equal(page.get().step, 'code');

  return page;
}

describe('the email step', () => {
  test('sends a code for the email typed, and only then asks for the code', async () => {
    const b = browser();
    const page = b.open();
    assert.equal(page.get().step, 'email');
    const sending = page.submit({ email: `  ${EMAIL} ` });
    assert.equal(page.get().busy, true);
    assert.equal(page.get().step, 'email', 'still on the email until the send is answered');
    await page.submit({ email: EMAIL });
    await sending;
    assert.deepEqual(b.asked, [['send', { email: EMAIL, type: 'sign-in' }]], 'one send');
    assert.equal(page.get().step, 'code');
    assert.equal(page.get().busy, false);
  });

  test('what is no address is refused here, without a send', async () => {
    const b = browser();
    const page = b.open();

    for (const email of ['', 'sam', 'sam@', 'sam@example', 'sam and co@example.com']) {
      await page.submit({ email });
      assert.equal(page.get().problem, 'email-invalid', email);
    }

    assert.deepEqual(b.asked, []);
  });

  test('a send that fails stays on the email and says why', async () => {
    const cases = [
      [LIMITED(), 'too-many'],
      [new TypeError('Failed to fetch'), 'offline'],
      [refused(500, 'Internal'), 'failed'],
      [refused(501, 'HTTP 501'), 'failed'],
      [refused(403, 'Invalid origin', 'feature_not_supported'), 'failed'],
      [refused(400, 'Email address is invalid', 'email_address_invalid'), 'email-invalid'],
    ];

    for (const [error, problem] of cases) {
      const b = browser();
      b.answers.push(error);
      const page = b.open();
      await page.submit({ email: EMAIL });
      assert.equal(page.get().step, 'email', problem);
      assert.equal(page.get().problem, problem);
      assert.equal(page.get().email, EMAIL, 'the address typed stays');
      assert.equal(page.get().busy, false);
      assert.equal(b.everyTab.kept.size, 0, 'nothing kept: no code was sent');
    }
  });
});

describe('what is kept', () => {
  test('a reload opens on the code step with the digits typed; a new tab on the code step', async () => {
    const b = browser();
    const tab = storage();
    const page = await onCodeStep(b, tab);
    page.typeCode('123');

    b.at.now += 2 * MINUTE;
    const reloaded = b.open(tab).get();
    assert.equal(reloaded.step, 'code');
    assert.equal(reloaded.email, EMAIL);
    assert.equal(reloaded.code, '123');

    const newTab = b.open().get();
    assert.equal(newTab.step, 'code');
    assert.equal(newTab.email, EMAIL);
    assert.equal(newTab.code, '', "another tab's digits are its own");
  });

  test('a whole code kept is not checked by itself after a reload', async () => {
    const b = browser();
    const tab = storage();
    const page = await onCodeStep(b, tab);
    b.answers.push(new TypeError('Failed to fetch'));
    page.typeCode('123456');
    await settled();
    assert.equal(page.get().problem, 'offline');
    const reloaded = b.open(tab);
    await settled();
    assert.equal(reloaded.get().code, '123456');
    assert.equal(b.asked.filter(([name]) => name === 'code').length, 1);
  });

  test('the wait and the tries used outlast a reload', async () => {
    const b = browser();
    const tab = storage();
    const page = await onCodeStep(b, tab);
    b.answers.push(WRONG(), WRONG());
    await page.submit({ code: '111111' });
    await page.submit({ code: '222222' });
    const reloaded = b.open(tab);
    assert.equal(reloaded.get().tries, 2);
    await reloaded.sendAgain();
    assert.equal(
      b.asked.filter(([name]) => name === 'send').length,
      1,
      'no second send inside the wait',
    );
  });

  test('after ten minutes, or with a clock moved back, the page starts again', async () => {
    for (const move of [10 * MINUTE, -5 * MINUTE]) {
      const b = browser();
      const tab = storage();
      const page = await onCodeStep(b, tab);
      page.typeCode('12');
      b.at.now += move;
      assert.equal(b.open(tab).get().step, 'email');
      assert.equal(b.everyTab.kept.size, 0, 'the address is gone from the browser');
      assert.equal(tab.kept.size, 0);
    }
  });

  test('another email, and a sign-in, leave nothing behind', async () => {
    const b = browser();
    const tab = storage();
    const page = await onCodeStep(b, tab);
    page.typeCode('12');
    page.go('email');
    assert.equal(page.get().step, 'email');
    assert.equal(page.get().email, EMAIL, 'the address is there to correct');
    assert.equal(page.get().code, '');
    assert.equal(b.everyTab.kept.size + tab.kept.size, 0);

    await page.submit({ email: EMAIL });
    await page.submit({ code: '123456' });
    assert.equal(page.get().step, 'finishing');
    assert.equal(b.everyTab.kept.size + tab.kept.size, 0);
  });

  test('storage that refuses, or holds something else, never stops a sign-in', async () => {
    const b = browser();
    const refuses = {
      getItem() {
        throw new Error('refused');
      },
      setItem() {
        throw new Error('refused');
      },
      removeItem() {
        throw new Error('refused');
      },
    };
    b.everyTab.getItem = refuses.getItem;
    b.everyTab.setItem = refuses.setItem;
    b.everyTab.removeItem = refuses.removeItem;
    const page = await onCodeStep(b, refuses);
    await page.submit({ code: '123456' });
    await page.finish();
    assert.equal(page.get().step, 'signed-in');

    for (const junk of ['{', '7', 'null', '[]', '{"email":3}', '{"email":"a@b.co"}']) {
      const other = browser();
      other.everyTab.setItem('sign-in:pending', junk);
      assert.equal(other.open().get().step, 'email', junk);
    }
  });

  test('a newer code asked for in another tab counts here too', async () => {
    const b = browser();
    const first = await onCodeStep(b);
    b.at.now += MINUTE;
    const second = b.open();
    await second.sendAgain();
    b.at.now += 4.5 * MINUTE;
    first.adopt();
    assert.equal(first.dead(), null, 'the newer code still works');
  });
});

describe('the code', () => {
  test('digits are read out of anything typed or pasted', () => {
    const { digitsIn } = logic;
    assert.equal(digitsIn('123456'), '123456');
    assert.equal(digitsIn('123 456'), '123456');
    assert.equal(digitsIn('123-456'), '123456');
    assert.equal(digitsIn(' 12a3 '), '123');
    assert.equal(digitsIn('Your sign-in code is 048213. It works for 5 minutes.'), '048213');
    assert.equal(digitsIn('Sent at 10:42: 048 213'), '048213');
    assert.equal(digitsIn('1234567'), '123456');
    assert.equal(digitsIn(''), '');
  });

  test('is checked once, as soon as it is whole', async () => {
    const b = browser();
    const page = await onCodeStep(b);

    for (const typed of ['1', '12', '123', '1234', '12345']) {
      page.typeCode(typed);
    }

    assert.equal(b.asked.length, 1, 'only the send');
    page.typeCode('123456');
    void page.submit({ code: '123456' });
    await settled();
    assert.deepEqual(b.asked.slice(1), [['code', { email: EMAIL, otp: '123456' }]]);
    assert.equal(page.get().step, 'finishing');
  });

  test('too short a code is refused here and costs no try', async () => {
    const b = browser();
    const page = await onCodeStep(b);
    await page.submit({ code: '123' });
    assert.equal(page.get().problem, 'code-short');
    assert.equal(page.get().tries, 0);
    assert.equal(b.asked.length, 1);
  });

  test('works for three tries, then no more until a new one is sent', async () => {
    const b = browser();
    const page = await onCodeStep(b);

    for (const [i, code] of ['111111', '222222'].entries()) {
      b.answers.push(WRONG());
      await page.submit({ code });
      assert.equal(page.get().problem, 'code-wrong');
      assert.equal(page.get().tries, i + 1);
      assert.equal(page.dead(), null);
    }

    b.answers.push(WRONG());
    await page.submit({ code: '333333' });
    assert.equal(page.get().problem, 'code-used-up');
    assert.equal(page.dead(), 'code-used-up');
    await page.submit({ code: '444444' });
    assert.equal(b.asked.filter(([name]) => name === 'code').length, 3, 'a fourth is never sent');

    b.at.now += MINUTE;
    await page.sendAgain();
    assert.equal(page.dead(), null);
    assert.equal(page.get().tries, 0);
    assert.equal(page.get().problem, null);
    assert.equal(page.get().sentAgain, true);
  });

  test('works for five minutes, by the page’s own clock', async () => {
    const b = browser();
    const page = await onCodeStep(b);
    b.at.now += 5 * MINUTE - 1;
    assert.equal(page.dead(), null);
    b.at.now += 1;
    assert.equal(page.dead(), 'code-expired');
    await page.submit({ code: '123456' });
    assert.equal(page.get().problem, 'code-expired');
    assert.equal(b.asked.length, 1, 'an old code is never sent');
  });

  test('a lost connection, too many requests and a server error cost no try and keep the code', async () => {
    for (const [error, problem] of [
      [new TypeError('Load failed'), 'offline'],
      [LIMITED(), 'too-many'],
      [refused(500, 'Internal'), 'failed'],
    ]) {
      const b = browser();
      const page = await onCodeStep(b);
      b.answers.push(error);
      await page.submit({ code: '123456' });
      assert.equal(page.get().problem, problem);
      assert.equal(page.get().tries, 0);
      assert.equal(page.get().code, '123456');
      assert.equal(page.get().step, 'code');
    }
  });

  test('an account that is blocked is told so, once its own code was right', async () => {
    const b = browser();
    const page = await onCodeStep(b);
    b.answers.push(
      refused(403, 'You have been banned from this application.', 'feature_not_supported'),
    );
    await page.submit({ code: '123456' });
    assert.equal(page.get().problem, 'blocked');
  });
});

describe('sending again', () => {
  test('waits 30 seconds, then sends once and forgets the old digits', async () => {
    const b = browser();
    const page = await onCodeStep(b);
    page.typeCode('12');
    b.at.now += 29_999;
    await page.sendAgain();
    assert.equal(b.asked.length, 1, 'too soon');
    b.at.now += 1;
    const again = page.sendAgain();
    void page.sendAgain();
    await again;
    assert.equal(b.asked.length, 2);
    assert.equal(page.get().code, '');
    assert.equal(page.get().sentAgain, true);
    await page.sendAgain();
    assert.equal(b.asked.length, 2, 'the wait starts again');
  });

  test('refused for too many, it waits a minute and keeps the step', async () => {
    const b = browser();
    const page = await onCodeStep(b);
    b.at.now += 30_000;
    b.answers.push(LIMITED());
    await page.sendAgain();
    assert.equal(page.get().step, 'code');
    assert.equal(page.get().problem, 'too-many');
    b.at.now += 59_999;
    await page.sendAgain();
    assert.equal(b.asked.length, 2);
    b.at.now += 1;
    await page.sendAgain();
    assert.equal(b.asked.length, 3);
  });
});

describe('whether an address has an account', () => {
  /*
   * With sign-up closed, Neon Auth answers a send the same for every address, but a code checked for an address
   * with an account is refused as wrong, expired or tried too often, and one for any other address always as
   * wrong. The page must show the same steps for both.
   */
  test('is never told: the page shows the same after every refusal Neon Auth gives', async () => {
    const seen = async (refusals) => {
      const b = browser();
      const page = await onCodeStep(b);
      const states = [];

      for (const refusal of refusals) {
        b.answers.push(refusal());
        await page.submit({ code: '111111' });
        const { step, problem, tries, sentAgain } = page.get();
        states.push({ step, problem, tries, sentAgain, dead: page.dead() });
      }

      return states;
    };
    const nobody = await seen([WRONG, WRONG, WRONG]);

    for (const refusals of [
      [WRONG, WRONG, USED_UP],
      [USED_UP, WRONG, WRONG],
      [EXPIRED, EXPIRED, EXPIRED],
      [WRONG, EXPIRED, USED_UP],
      [() => refused(404, 'User not found', 'user_not_found'), WRONG, WRONG],
    ]) {
      assert.deepEqual(await seen(refusals), nobody);
    }
  });

  test('nor by the words for a closed app, which hold for everyone', async () => {
    const source = fs.readFileSync(path.join(ROOT, LOOK), 'utf8');
    const closed = source.slice(source.indexOf('  closed: {'), source.indexOf('  unknown: {'));
    const unknown = source.slice(source.indexOf('  unknown: {'), source.indexOf('const PROBLEMS'));

    for (const words of [closed, unknown]) {
      assert.ok(words.includes('If you can sign in with ${email}'), 'the code step says "if"');
      assert.doesNotMatch(
        words,
        /We sent|no account|don’t have an account|new here\? (sign|create)/i,
      );
    }
  });
});

describe('what the page says was sent', () => {
  test('follows the setting as each code is sent, not as it was when the page loaded', async () => {
    const b = browser({ signUp: 'open' });
    const page = await onCodeStep(b);
    assert.equal(page.get().sentWhile, 'open');
    assert.equal(b.setting.asked, 1);

    b.setting.signUp = 'closed';
    b.at.now += MINUTE;
    await page.sendAgain();
    assert.equal(page.get().sentWhile, 'closed');
    assert.equal(page.get().signUp, 'closed', 'and the email step says so too');
  });

  test('is never "we sent" when the server can’t say, or takes too long', async (t) => {
    const b = browser();
    b.setting.signUp = new TypeError('Failed to fetch');
    const page = await onCodeStep(b);
    assert.equal(page.get().sentWhile, 'unknown');
    assert.equal(page.get().signUp, null, 'what the page loaded with stands on the email step');

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const slow = browser();
    slow.setting.signUp = new Promise(() => {});
    const waiting = slow.open();
    const sending = waiting.submit({ email: EMAIL });
    await settled();
    assert.equal(waiting.get().step, 'email');
    t.mock.timers.tick(3_000);
    await sending;
    assert.equal(waiting.get().step, 'code');
    assert.equal(waiting.get().sentWhile, 'unknown');
  });

  test('is kept with the code over a reload', async () => {
    const b = browser({ signUp: 'open' });
    const tab = storage();
    await onCodeStep(b, tab);
    b.setting.signUp = 'closed';
    assert.equal(b.open(tab).get().sentWhile, 'open', 'that code was sent');
  });
});

describe('an answer that never comes', () => {
  test('ends in the lost connection’s words after 20 seconds, and the page can be used again', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const b = browser();
    const page = await onCodeStep(b);
    b.answers.push(new Promise(() => {}));
    const checking = page.submit({ code: '123456' });
    await settled();
    t.mock.timers.tick(19_000);
    await settled();
    assert.equal(page.get().busy, true);
    t.mock.timers.tick(1_000);
    await checking;
    assert.equal(page.get().busy, false);
    assert.equal(page.get().problem, 'offline');
    assert.equal(page.get().tries, 0);
    page.go('email');
    assert.equal(page.get().step, 'email');
  });
});

describe('after the code', () => {
  /** The page once a right code was taken, with what the reads of the session give. */
  const taken = async (b, ...reads) => {
    b.reads.splice(0, Infinity, ...reads);
    const page = await onCodeStep(b);
    await page.submit({ code: '123456' });
    assert.equal(page.get().step, 'finishing', 'nobody is told "you’re in" yet');

    return page;
  };

  test('someone new is asked for a name once their session is read, and may skip it', async () => {
    const b = browser({ asksName: true });
    const page = await taken(b, session('', 200));
    assert.equal(await page.finish(), null);
    assert.equal(page.get().step, 'name');
    await page.submit({ name: '  Sam Rivers ' });
    assert.deepEqual(b.asked.at(-1), ['name', { name: 'Sam Rivers' }]);
    await page.finish();
    assert.equal(page.get().step, 'signed-in', 'and not asked again');

    for (const leave of [(p) => p.skipName(), (p) => p.submit({ name: ' ' })]) {
      const other = browser({ asksName: true });
      const second = await taken(other, session('', 200));
      await second.finish();
      await leave(second);
      await second.finish();
      assert.equal(second.get().step, 'signed-in');
      assert.equal(other.asked.filter(([name]) => name === 'name').length, 0);
    }
  });

  test('someone with a name, someone who skipped it before, or an app that asks for none, goes straight on', async () => {
    for (const [asksName, read] of [
      [true, session('Sam', 200)],
      [true, session('')],
      [true, session('', 2 * MINUTE)],
      [true, { user: { name: '' }, session: {} }],
      [false, session('', 200)],
    ]) {
      const page = await taken(browser({ asksName }), read);
      await page.finish();
      assert.equal(page.get().step, 'signed-in');
    }
  });

  test('a name that can’t be saved keeps the step, so it can be tried again or skipped', async () => {
    const b = browser({ asksName: true });
    const page = await taken(b, session('', 200));
    await page.finish();
    b.answers.push(refused(500, 'Internal'));
    await page.submit({ name: 'Sam' });
    assert.equal(page.get().step, 'name');
    assert.equal(page.get().problem, 'failed');
    page.skipName();
    await page.finish();
    assert.equal(page.get().step, 'signed-in');
  });

  test('a browser that kept no session is told so, on the email step, once a second read says it too', async () => {
    for (const asksName of [false, true]) {
      const page = await taken(browser({ asksName }), null);
      assert.ok((await page.finish()) > 0, 'read again after a wait');
      assert.equal(page.get().step, 'finishing');
      assert.equal(page.get().problem, null);
      assert.equal(await page.finish(), null);
      assert.equal(page.get().step, 'email');
      assert.equal(page.get().problem, 'not-kept');
      assert.equal(page.get().email, EMAIL);
    }
  });

  test('a read that fails or takes long never blames the browser: it is read until it answers', async (t) => {
    const lost = new TypeError('Failed to fetch');
    const page = await taken(browser(), null, lost, lost, lost, session('Sam'));

    assert.ok((await page.finish()) > 0);

    for (let i = 0; i < 3; i += 1) {
      assert.ok((await page.finish()) > 0);
      assert.equal(page.get().step, 'finishing');
      assert.equal(page.get().problem, 'slow');
    }

    assert.equal(await page.finish(), null);
    assert.equal(page.get().step, 'signed-in');
    assert.equal(page.get().problem, null);

    t.mock.timers.enable({ apis: ['setTimeout'] });
    let answer;
    const late = await taken(browser(), new Promise((resolve) => (answer = resolve)));
    const reading = late.finish();
    assert.equal(late.finish(), reading, 'one read at a time');
    t.mock.timers.tick(19_000);
    assert.equal(late.get().problem, null);
    t.mock.timers.tick(41_000);
    assert.equal(late.get().problem, 'slow');
    assert.equal(late.get().step, 'finishing');
    answer(session('Sam'));
    await reading;
    assert.equal(late.get().step, 'signed-in');
  });

  test('a read that is never answered is given up after 20 seconds and read again', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const page = await taken(browser(), NEVER, session('Sam'));
    const reading = page.finish();
    await settled();
    t.mock.timers.tick(19_999);
    await settled();
    assert.equal(page.get().problem, null);
    t.mock.timers.tick(1);
    assert.ok((await reading) > 0, 'read again after a wait');
    assert.equal(page.get().problem, 'slow');
    assert.equal(page.get().step, 'finishing');
    assert.equal(await page.finish(), null);
    assert.equal(page.get().step, 'signed-in');
  });

  test('goes on only to a page of this app', () => {
    const { pageAfter, signInPath } = logic;
    const next = (path) => new URLSearchParams(signInPath(path).split('?')[1]).get('next');
    assert.equal(signInPath(), '/sign-in');
    assert.equal(pageAfter(next('/bookings?day=2#top'), '/'), '/bookings?day=2#top');
    assert.equal(pageAfter(null, '/home'), '/home');

    for (const bad of [
      'https://evil.example/',
      '//evil.example/',
      '/\\evil.example/',
      '/\t/evil.example/',
      '/./\\evil.example',
      '/a/..//evil.example',
      'javascript:alert(1)',
      'bookings',
      '',
      '/sign-in',
      '/sign-in?next=/sign-in',
      '/api/auth/sign-out',
    ]) {
      assert.equal(pageAfter(bad, '/home'), '/home', JSON.stringify(bad));
    }
  });
});

describe('a password, in an app that has it on', () => {
  test('signs in, and says the same for a wrong password and an unknown email', async () => {
    const b = browser();
    const page = b.open();
    page.go('password');
    await page.submit({ email: EMAIL, password: 'correct horse' });
    assert.deepEqual(b.asked, [['password', { email: EMAIL, password: 'correct horse' }]]);
    await page.finish();
    assert.equal(page.get().step, 'signed-in');
    assert.equal(page.get().password, '', 'the password is not kept');

    for (const error of [
      refused(400, 'Invalid login credentials', 'invalid_credentials'),
      refused(401, 'Invalid email or password', 'invalid_credentials'),
      refused(404, 'User not found', 'user_not_found'),
    ]) {
      const other = browser();
      const second = other.open();
      second.go('password');
      other.answers.push(error);
      await second.submit({ email: EMAIL, password: 'nope' });
      assert.equal(second.get().problem, 'password-wrong');
    }
  });

  test('an email never confirmed is sent to the code, which confirms it', async () => {
    const b = browser();
    const page = b.open();
    page.go('password');
    b.answers.push(refused(422, 'Email not confirmed', 'email_not_confirmed'));
    await page.submit({ email: EMAIL, password: 'right' });
    assert.equal(page.get().problem, 'password-unconfirmed');
    page.go('email');
    assert.equal(page.get().email, EMAIL);
  });
});

describe('whether sign-up is open, read from Neon Auth', () => {
  const REQUEST = new Request('https://app.example/sign-in');
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let sent;
  let copies = 0;
  let ahead;

  /** The file with nothing remembered yet, as a Worker that just started. */
  const fresh = () =>
    load('src/server/neon-auth/sign-up.ts', `sign-up-${(copies += 1)}.mjs`, {
      '../same-origin': './same-origin.mjs',
    });

  const answers = (status, body) => {
    globalThis.fetch = async (url, init) => {
      sent.push({ url: String(url), init });

      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    };
  };

  before(async () => {
    await load('src/server/same-origin.ts', 'same-origin.mjs');
  });

  beforeEach(() => {
    sent = [];
    ahead = 0;
    Date.now = () => realNow() + ahead;
    globalThis.__signInCheckEnv = { VITE_NEON_AUTH_URL: 'https://neon.example/db/auth' };
  });

  after(() => {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  });

  test('closed and open are Neon’s own answers, asked with a sign-up that can never make an account', async () => {
    for (const [code, value] of [
      ['EMAIL_PASSWORD_SIGN_UP_DISABLED', 'closed'],
      ['EMAIL_AND_PASSWORD_SIGN_UP_IS_NOT_ENABLED', 'closed'],
      ['PASSWORD_TOO_SHORT', 'open'],
    ]) {
      const { readSignUp } = await fresh();
      answers(400, { code, message: 'x' });
      assert.equal(await readSignUp(REQUEST), value, code);
    }

    const [{ url, init }] = sent;
    assert.equal(url, 'https://neon.example/db/auth/sign-up/email');
    const body = JSON.parse(init.body);
    assert.ok(body.password.length < 6, 'a password every Neon Auth refuses');
    assert.match(body.email, /\.invalid$/, 'an address nobody can own');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('origin'), 'https://app.example');
    assert.equal(headers.has('cookie'), false, 'nobody’s cookies');
  });

  test('anything else is unknown, never guessed', async () => {
    for (const [status, body] of [
      [429, { message: 'Too many requests. Please try again later.' }],
      [400, { code: 'VALIDATION_ERROR' }],
      [403, { code: 'INVALID_ORIGIN' }],
      [200, { user: { id: 'x' } }],
      [400, { code: 'constructor' }],
      [500, 'oops'],
      [200, 'null'],
    ]) {
      const { readSignUp } = await fresh();
      answers(status, body);
      assert.equal(await readSignUp(REQUEST), 'unknown', JSON.stringify(body));
    }

    const { readSignUp } = await fresh();
    globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };
    assert.equal(await readSignUp(REQUEST), 'unknown');
    globalThis.__signInCheckEnv = {};
    assert.equal(await (await fresh()).readSignUp(REQUEST), 'unknown', 'no database yet');
  });

  test('a published site asks from its own address; the dev server from localhost first, then its own', async () => {
    const trusting = (trusted) => {
      globalThis.fetch = async (_, init) => {
        const origin = new Headers(init.headers).get('origin');
        sent.push(origin);

        return Response.json(
          { code: trusted === origin ? 'EMAIL_PASSWORD_SIGN_UP_DISABLED' : 'INVALID_ORIGIN' },
          { status: trusted === origin ? 400 : 403 },
        );
      };
    };
    trusting('https://app.example');
    assert.equal(await (await fresh()).readSignUp(REQUEST), 'closed');
    assert.deepEqual(sent, ['https://app.example']);

    globalThis.__signInCheckEnv.DEV = true;
    const box = new Request('https://5173-box0box0box0.e2b.app/sign-in');
    sent = [];
    trusting('http://localhost:5173');
    assert.equal(await (await fresh()).readSignUp(box), 'closed');
    assert.deepEqual(sent, ['http://localhost:5173'], "the box's address is never needed");

    // An app that turned localhost off: the preview's own address, when the request carries it.
    sent = [];
    trusting('https://app.example');
    assert.equal(await (await fresh()).readSignUp(REQUEST), 'closed');
    assert.equal(sent.length, 2);
    trusting('https://elsewhere.example');
    assert.equal(await (await fresh()).readSignUp(box), 'unknown');
  });

  test('an answer is used for 30 seconds, then asked again: a switch shows with no publish', async () => {
    const { readSignUp } = await fresh();
    answers(400, { code: 'EMAIL_PASSWORD_SIGN_UP_DISABLED' });
    assert.equal(await readSignUp(REQUEST), 'closed');
    answers(400, { code: 'PASSWORD_TOO_SHORT' });
    ahead = 29_000;
    assert.equal(await readSignUp(REQUEST), 'closed');
    assert.equal(sent.length, 1);
    ahead = 31_000;
    assert.equal(await readSignUp(REQUEST), 'open');
  });

  test('when Neon can’t be asked, the last answer stands in for ten minutes', async () => {
    const { readSignUp } = await fresh();
    answers(400, { code: 'PASSWORD_TOO_SHORT' });
    assert.equal(await readSignUp(REQUEST), 'open');
    answers(429, {});
    ahead = 9 * MINUTE;
    assert.equal(await readSignUp(REQUEST), 'open');
    ahead = 11 * MINUTE;
    assert.equal(await readSignUp(REQUEST), 'unknown');
  });

  test('asked for now, an older answer never stands in', async () => {
    const { readSignUp } = await fresh();
    answers(400, { code: 'PASSWORD_TOO_SHORT' });
    assert.equal(await readSignUp(REQUEST), 'open');
    answers(400, { code: 'EMAIL_PASSWORD_SIGN_UP_DISABLED' });
    ahead = 5_000;
    assert.equal(await readSignUp(REQUEST), 'open', 'a page load may use it');
    assert.equal(await readSignUp(REQUEST, 'now'), 'closed');
    assert.equal(await readSignUp(REQUEST), 'closed', 'and the next page load follows');
    answers(429, {});
    ahead = 10_000;
    assert.equal(await readSignUp(REQUEST, 'now'), 'unknown');
    assert.equal(await readSignUp(REQUEST), 'closed');
  });

  test('everyone who asks at the same moment shares one read', async () => {
    const { readSignUp } = await fresh();
    const held = [];
    globalThis.fetch = (url) =>
      new Promise((resolve) => {
        sent.push(String(url));
        held.push((code) => resolve(Response.json({ code }, { status: 400 })));
      });
    const page = new Request('https://app.example/sign-in?next=/bookings');
    const asks = Array.from({ length: 20 }, (_, i) =>
      i % 2 ? readSignUp(page) : readSignUp(REQUEST, 'now'),
    );
    await settled();
    assert.equal(sent.length, 1);
    held[0]('PASSWORD_TOO_SHORT');
    assert.deepEqual(await Promise.all(asks), Array(20).fill('open'));

    // It is shared while it is under way, not after: the next one asks anew.
    ahead = 5_000;
    const next = readSignUp(REQUEST, 'now');
    await settled();
    assert.equal(sent.length, 2);
    held[1]('EMAIL_PASSWORD_SIGN_UP_DISABLED');
    assert.equal(await next, 'closed');
  });

  test('a read that fails fails for everyone who shared it, and the next one asks anew', async () => {
    const { readSignUp } = await fresh();
    answers(429, {});
    const asks = [readSignUp(REQUEST, 'now'), readSignUp(REQUEST), readSignUp(REQUEST, 'now')];
    assert.deepEqual(await Promise.all(asks), ['unknown', 'unknown', 'unknown']);
    assert.equal(sent.length, 1);
    answers(400, { code: 'PASSWORD_TOO_SHORT' });
    assert.equal(await readSignUp(REQUEST, 'now'), 'open');
  });

  test('an address Neon Auth doesn’t trust never answers for one it does', async () => {
    const { readSignUp } = await fresh();
    globalThis.fetch = async (_, init) => {
      const trusted = new Headers(init.headers).get('origin') === 'https://app.example';

      return Response.json({ code: trusted ? 'PASSWORD_TOO_SHORT' : 'INVALID_ORIGIN' });
    };
    const other = new Request('https://old-address.example/sign-in');
    assert.deepEqual(await Promise.all([readSignUp(other, 'now'), readSignUp(REQUEST, 'now')]), [
      'unknown',
      'open',
    ]);
  });

  test('a shared read whose own visitor left holds nobody else for longer than a read may take', async (t) => {
    const { readSignUp } = await fresh();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    // Cloudflare ends a request's work with the request: its promises then never settle.
    globalThis.fetch = () => new Promise(() => {});
    void readSignUp(REQUEST);
    await settled();
    const joined = readSignUp(REQUEST, 'now');
    await settled();
    t.mock.timers.tick(1_500);
    assert.equal(await joined, 'unknown');

    answers(400, { code: 'PASSWORD_TOO_SHORT' });
    ahead = 1_600;
    assert.equal(
      await readSignUp(REQUEST, 'now'),
      'open',
      'the one left behind is not joined again',
    );
  });

  test('Neon that never answers holds the page for a second and a half at most', async () => {
    const { readSignUp } = await fresh();
    globalThis.fetch = (_, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    // The abort's own timer doesn't keep Node running: this one does.
    const awake = setInterval(() => {}, 100);
    const started = realNow();

    try {
      assert.equal(await readSignUp(REQUEST), 'unknown');
    } finally {
      clearInterval(awake);
    }

    assert.ok(realNow() - started < 2_500);
  });
});

describe('where things are', () => {
  const text = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  test('the logic holds no look, and the look no calls to Neon Auth', () => {
    const source = text(LOGIC);
    assert.doesNotMatch(source, /className|from '@\/components/);
    const look = text(LOOK);
    assert.doesNotMatch(look, /getAuthClient|useAuthSession|localStorage|sessionStorage|fetch\(/);
    assert.doesNotMatch(
      look,
      /#[0-9a-f]{3,8}\b|\brgb\(|oklch\(/i,
      'the look uses the app’s tokens',
    );
  });

  test('the page is on the list of pages, and the notes send the reader to it', () => {
    assert.match(text('src/routes.ts'), /route\('sign-in', 'routes\/sign-in\.tsx'\)/);
    for (const rel of ['src/lib/neon-auth.ts', 'README.md']) {
      assert.ok(text(rel).includes('src/features/sign-in/sign-in-look.tsx'), rel);
    }
  });
});
