import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate, useRevalidator, useSearchParams } from 'react-router';
import { getAuthClient, useAuthSession } from '@/lib/neon-auth';
import type { SignUp } from '@/server/neon-auth/sign-up';

/*
 * How signing in works, finished and tested. Don't edit this file, copy it or
 * write another sign-in: change how the page looks and what it says in
 * src/features/sign-in/sign-in-look.tsx, and its settings (SIGN_IN) there too.
 *
 * One page signs people in and signs new people up. A person types their email,
 * gets a 6-digit code by email and types it. While sign-up is open a new
 * address's first code makes its account; while it is closed only people added
 * to the app get a code. The page's loader reads which one it is, so nothing in
 * the app's code says it.
 *
 * To send someone to it, use the path signInPath() gives, which brings them back
 * after. A page only signed-in people may see:
 *   const { data, isPending } = useAuthSession();
 *   const navigate = useNavigate();
 *   useEffect(() => {
 *     if (!isPending && !data) navigate(signInPath('/bookings'), { replace: true });
 *   }, [data, isPending, navigate]);
 *   if (!data) return null;
 * What that page shows still has to be protected where it is stored (Row-Level
 * Security, or a check in the /api/* route). To have someone sign in again (an
 * answer with the code sign_in_again), sign them out first: this page sends a
 * signed-in person straight on.
 *
 * What it takes care of:
 *   - the code step and the digits typed so far are still there after leaving
 *     for the mail app, a reload or a new tab;
 *   - a code can be typed, pasted (in a whole sentence too) or filled in by the
 *     phone, and is checked as soon as it has six digits;
 *   - a code works for 5 minutes and 3 tries, as Neon Auth has it, and a new one
 *     can be asked for after a short wait;
 *   - the page never says whether an address has an account: what it says after a
 *     send or a wrong code depends only on what the person did, never on which
 *     refusal Neon Auth gave;
 *   - a signed-in person is sent on without seeing the form;
 *   - labels, focus, spoken messages and the phone's keyboards.
 */

export const CODE_LENGTH = 6;
export const CODE_MINUTES = 5;
export const CODE_TRIES = 3;

const CODE_MS = CODE_MINUTES * 60_000;
/** How long a reload or a new tab opens on the code step again. */
const KEEP_MS = 10 * 60_000;
const NEXT_CODE_MS = 30_000;
const LIMITED_MS = 60_000;
/** How long a sign-in Neon accepted may take to show in this browser. */
const SETTLE_MS = 8_000;

const PENDING_KEY = 'sign-in:pending';
const DIGITS_KEY = 'sign-in:digits';

/** The settings an app may change, in sign-in-look.tsx's SIGN_IN. */
export interface SignInSettings {
  /** Where a person goes after signing in, unless the page that sent them here says otherwise. */
  home: string;
  /** Offers a password as well as a code: only for an app whose people already have passwords. */
  password: boolean;
  /** Asks someone new for their name, which they may skip, once they are in. */
  askName: boolean;
}

/** What the page shows: `moment` is a short wait, for a session being read or a sign-in finishing. */
export type SignInStep = 'moment' | 'email' | 'code' | 'password' | 'name';

/** What went wrong, for the page to put in words. */
export type SignInProblem =
  | 'email-invalid'
  | 'code-short'
  | 'code-wrong'
  | 'code-used-up'
  | 'code-expired'
  | 'password-wrong'
  | 'password-unconfirmed'
  | 'too-many'
  | 'blocked'
  | 'offline'
  | 'not-kept'
  | 'failed';

type Step = 'email' | 'code' | 'password' | 'name' | 'signed-in';

interface SignInState {
  step: Step;
  email: string;
  code: string;
  password: string;
  name: string;
  busy: boolean;
  problem: SignInProblem | null;
  /** Counts problems, so the same one twice is spoken twice. */
  problems: number;
  sentAt: number;
  /** Codes refused since the last one was sent. */
  tries: number;
  nextCodeAt: number;
  sentAgain: boolean;
}

const START: SignInState = {
  step: 'email',
  email: '',
  code: '',
  password: '',
  name: '',
  busy: false,
  problem: null,
  problems: 0,
  sentAt: 0,
  tries: 0,
  nextCodeAt: 0,
  sentAgain: false,
};

interface Answer {
  data?: { user?: { name?: string | null } | null } | null;
  error?: unknown;
}

/** The auth client's calls this page makes. */
export interface SignInCalls {
  emailOtp: {
    sendVerificationOtp(body: { email: string; type: 'sign-in' }): Promise<{ error?: unknown }>;
  };
  signIn: {
    emailOtp(body: { email: string; otp: string }): Promise<Answer>;
    email(body: { email: string; password: string }): Promise<Answer>;
  };
  updateUser(body: { name: string }): Promise<{ error?: unknown }>;
}

export interface SignInParts {
  calls(): Promise<SignInCalls>;
  /** Kept for every tab, and for this tab only; null where the browser refuses storage. */
  everyTab: Storage | null;
  thisTab: Storage | null;
  now(): number;
}

/** Six digits out of whatever was typed or pasted: "Your code is 123 456." gives 123456. */
export function digitsIn(text: string): string {
  const whole = /(?:^|\D)(\d{3}[\s-]?\d{3})(?!\d)/.exec(text);

  return (whole ? whole[1] : text).replace(/\D/g, '').slice(0, CODE_LENGTH);
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Refusal = 'limited' | 'blocked' | 'unconfirmed' | 'email' | 'refused' | 'offline' | 'failed';

/** Neon Auth's refusal, as the auth client throws it. */
function refusalOf(error: unknown): Refusal {
  const { status, code, message } = (error ?? {}) as Record<string, unknown>;
  const said = `${typeof code === 'string' ? code : ''} ${typeof message === 'string' ? message : ''}`;

  if (typeof status !== 'number' || status === 0) {
    return error instanceof TypeError || /fetch|network|load failed/i.test(said)
      ? 'offline'
      : 'failed';
  }

  if (status === 429) {
    return 'limited';
  }

  if (status >= 500) {
    return 'failed';
  }

  if (/banned/i.test(said)) {
    return 'blocked';
  }

  if (/email_not_confirmed|email not verified|not confirmed/i.test(said)) {
    return 'unconfirmed';
  }

  if (/\botp\b|too many attempts|user not found|user_not_found|credentials|password/i.test(said)) {
    return 'refused';
  }

  return /email/i.test(said) ? 'email' : 'failed';
}

/** Whether the last code can still work: it is over 5 minutes old, or was tried 3 times. */
function deadCode(state: SignInState, now: number): 'code-expired' | 'code-used-up' | null {
  if (state.step !== 'code') {
    return null;
  }

  if (state.tries >= CODE_TRIES) {
    return 'code-used-up';
  }

  return now - state.sentAt >= CODE_MS ? 'code-expired' : null;
}

function read(storage: Storage | null, key: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(key) ?? 'null');

    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function write(storage: Storage | null, key: string, value: object | null): void {
  try {
    if (value) {
      storage?.setItem(key, JSON.stringify(value));
    } else {
      storage?.removeItem(key);
    }
  } catch {
    // No room, or storage refused: the step then lasts as long as the page.
  }
}

/** The steps, apart from React: what is typed, what is kept and what is asked of Neon Auth. */
export function createSignIn(parts: SignInParts) {
  const listeners = new Set<() => void>();
  let asksName = false;
  let state = restored();

  /** The code step kept by this browser, while its code is recent. */
  function kept(): Partial<SignInState> | null {
    const pending = read(parts.everyTab, PENDING_KEY);
    const { email, sentAt, tries, nextCodeAt } = pending ?? {};

    if (typeof email !== 'string' || typeof sentAt !== 'number') {
      return null;
    }

    const age = parts.now() - sentAt;

    // A time ahead of the clock means the clock was moved: nothing here can be trusted.
    if (age >= KEEP_MS || age < -LIMITED_MS) {
      write(parts.everyTab, PENDING_KEY, null);
      write(parts.thisTab, DIGITS_KEY, null);

      return null;
    }

    return {
      email,
      sentAt,
      tries: typeof tries === 'number' ? tries : 0,
      nextCodeAt: typeof nextCodeAt === 'number' ? Math.min(nextCodeAt, sentAt + LIMITED_MS) : 0,
    };
  }

  function restored(): SignInState {
    const pending = kept();

    if (!pending) {
      return START;
    }

    const typed = read(parts.thisTab, DIGITS_KEY);
    const mine = typed?.sentAt === pending.sentAt && typeof typed?.code === 'string';

    return {
      ...START,
      ...pending,
      step: 'code',
      code: mine ? digitsIn(typed.code as string) : '',
    };
  }

  function set(change: Partial<SignInState>): void {
    state = {
      ...state,
      ...change,
      problems: change.problem ? state.problems + 1 : state.problems,
    };
    listeners.forEach((listener) => listener());
  }

  function keepPending(): void {
    const { email, sentAt, tries, nextCodeAt } = state;
    write(parts.everyTab, PENDING_KEY, { email, sentAt, tries, nextCodeAt });
  }

  function forgetPending(): void {
    write(parts.everyTab, PENDING_KEY, null);
    write(parts.thisTab, DIGITS_KEY, null);
  }

  function keepDigits(): void {
    write(
      parts.thisTab,
      DIGITS_KEY,
      state.code ? { sentAt: state.sentAt, code: state.code } : null,
    );
  }

  async function sendCode(email: string, again: boolean): Promise<void> {
    if (state.busy) {
      return;
    }

    if (!EMAIL.test(email)) {
      set({ email, problem: 'email-invalid' });

      return;
    }

    set({ email, busy: true, problem: null, sentAgain: false });

    try {
      const auth = await parts.calls();
      const { error } = await auth.emailOtp.sendVerificationOtp({ email, type: 'sign-in' });

      if (error) {
        throw error;
      }

      const sentAt = parts.now();
      set({
        step: 'code',
        busy: false,
        code: '',
        password: '',
        sentAt,
        tries: 0,
        nextCodeAt: sentAt + NEXT_CODE_MS,
        sentAgain: again,
      });
      keepPending();
      keepDigits();
    } catch (error) {
      const why = refusalOf(error);

      if (why === 'limited') {
        set({ busy: false, problem: 'too-many', nextCodeAt: parts.now() + LIMITED_MS });
      } else if (why === 'email' && state.step === 'email') {
        set({ busy: false, problem: 'email-invalid' });
      } else {
        set({ busy: false, problem: why === 'offline' ? 'offline' : 'failed' });
      }
    }
  }

  function signedIn(answer: Answer): void {
    const nameless = !answer.data?.user?.name?.trim();
    forgetPending();
    set({
      step: nameless && answer.data?.user && asksName ? 'name' : 'signed-in',
      busy: false,
      code: '',
      password: '',
      problem: null,
    });
  }

  async function checkCode(typed: string): Promise<void> {
    if (state.busy || state.step !== 'code') {
      return;
    }

    const code = digitsIn(typed);
    const dead = deadCode(state, parts.now());

    if (dead || code.length < CODE_LENGTH) {
      set({ code, problem: dead ?? 'code-short' });

      return;
    }

    set({ code, busy: true, problem: null, sentAgain: false });

    try {
      const auth = await parts.calls();
      const answer = await auth.signIn.emailOtp({ email: state.email, otp: code });

      if (answer.error) {
        throw answer.error;
      }

      signedIn(answer);
    } catch (error) {
      const why = refusalOf(error);

      if (why === 'refused') {
        const tries = state.tries + 1;
        set({ busy: false, tries, problem: tries >= CODE_TRIES ? 'code-used-up' : 'code-wrong' });
        keepPending();
      } else {
        set({ busy: false, problem: problemFor(why) });
      }
    }
  }

  async function checkPassword(email: string, password: string): Promise<void> {
    if (state.busy) {
      return;
    }

    if (!EMAIL.test(email)) {
      set({ email, password, problem: 'email-invalid' });

      return;
    }

    set({ email, password, busy: true, problem: null });

    try {
      const auth = await parts.calls();
      const answer = await auth.signIn.email({ email, password });

      if (answer.error) {
        throw answer.error;
      }

      signedIn(answer);
    } catch (error) {
      const why = refusalOf(error);
      set({
        busy: false,
        problem: why === 'refused' || why === 'email' ? 'password-wrong' : problemFor(why),
      });
    }
  }

  async function saveName(typed: string): Promise<void> {
    const name = typed.trim();

    if (state.busy) {
      return;
    }

    if (!name) {
      set({ step: 'signed-in', problem: null });

      return;
    }

    set({ name, busy: true, problem: null });

    try {
      const { error } = await (await parts.calls()).updateUser({ name });

      if (error) {
        throw error;
      }

      set({ busy: false, step: 'signed-in' });
    } catch (error) {
      set({ busy: false, problem: problemFor(refusalOf(error)) });
    }
  }

  return {
    get: () => state,
    /** Whether someone without a name is asked for one. */
    askName(yes: boolean) {
      asksName = yes;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);

      return () => void listeners.delete(listener);
    },
    type(field: 'email' | 'password' | 'name', value: string) {
      set({ [field]: value, problem: null });
    },
    /** The code field changed: checks the code as soon as it is whole. */
    typeCode(value: string) {
      const code = digitsIn(value);
      const whole = code.length === CODE_LENGTH && code !== state.code;
      set({ code, problem: deadCode(state, parts.now()) ? state.problem : null });
      keepDigits();

      if (whole) {
        void checkCode(code);
      }
    },
    submit(fields: { email?: string; code?: string; password?: string; name?: string }) {
      switch (state.step) {
        case 'email':
          return sendCode((fields.email ?? state.email).trim(), false);
        case 'code':
          return checkCode(fields.code ?? state.code);
        case 'password':
          return checkPassword(
            (fields.email ?? state.email).trim(),
            fields.password ?? state.password,
          );
        case 'name':
          return saveName(fields.name ?? state.name);
        default:
          return Promise.resolve();
      }
    },
    sendAgain() {
      return state.step === 'code' && parts.now() >= state.nextCodeAt
        ? sendCode(state.email, true)
        : Promise.resolve();
    },
    /** Back to the email, or from one way of signing in to the other. */
    go(step: 'email' | 'password') {
      if (state.busy) {
        return;
      }

      forgetPending();
      set({ step, code: '', password: '', problem: null, sentAgain: false });
    },
    skipName() {
      set({ step: 'signed-in', problem: null });
    },
    /** Neon accepted the sign-in and this browser shows none: it kept no cookie. */
    notKept() {
      set({ ...START, email: state.email, problem: 'not-kept' });
    },
    /** Another tab of this browser asked for a newer code for the same address. */
    adopt() {
      const pending = state.step === 'code' && !state.busy ? kept() : null;

      if (pending?.email === state.email && pending.sentAt !== state.sentAt) {
        set({ ...pending, code: '', problem: null });
      } else if (pending?.email === state.email && pending.tries !== state.tries) {
        set({ tries: pending.tries });
      }
    },
    dead: () => deadCode(state, parts.now()),
  };
}

function problemFor(why: Refusal): SignInProblem {
  switch (why) {
    case 'limited':
      return 'too-many';
    case 'blocked':
      return 'blocked';
    case 'unconfirmed':
      return 'password-unconfirmed';
    case 'offline':
      return 'offline';
    default:
      return 'failed';
  }
}

const SIGN_IN_PATH = '/sign-in';

/** The sign-in page's path, for a link or a redirect; `next` is the page to come back to. */
export function signInPath(next?: string): string {
  return next ? `${SIGN_IN_PATH}?next=${encodeURIComponent(next)}` : SIGN_IN_PATH;
}

/** The page to go to after: only a page of this app, never another site, an /api/* route or this page. */
export function pageAfter(next: string | null, home: string): string {
  if (!next || !/^\/(?![/\\])/.test(next)) {
    return home;
  }

  try {
    const url = new URL(next, 'https://this-app.invalid');
    const elsewhere = url.origin !== 'https://this-app.invalid' || /^\/[/\\]/.test(url.pathname);

    return elsewhere || /^\/(api|sign-in)(\/|$)/.test(url.pathname)
      ? home
      : `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return home;
  }
}

function browserStorage(kind: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window[kind];
  } catch {
    return null;
  }
}

// Whether the browser has taken the page over: false in the server's HTML and while it hydrates.
const neverChanges = () => () => {};
const inBrowser = () => true;
const onServer = () => false;

const HINT_ID = 'sign-in-hint';
const PROBLEM_ID = 'sign-in-problem';

const FIELD_OF: Record<Exclude<Step, 'signed-in'>, 'email' | 'code' | 'password' | 'name'> = {
  email: 'email',
  code: 'code',
  password: 'password',
  name: 'name',
};

/**
 * Everything the page shows and does. Spread each part onto its element as it is
 * (`<form {...flow.form}>`, `<Input {...flow.codeField} />`): they carry the
 * values, the labels, the phone's keyboards and what a screen reader says.
 */
export function useSignIn(
  { signUp, maybeSignedIn }: { signUp: SignUp; maybeSignedIn: boolean },
  settings: SignInSettings,
) {
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const [search] = useSearchParams();
  const session = useAuthSession();
  const [signIn] = useState(() =>
    createSignIn({
      calls: async () => (await getAuthClient()) as unknown as SignInCalls,
      everyTab: browserStorage('localStorage'),
      thisTab: browserStorage('sessionStorage'),
      now: () => Date.now(),
    }),
  );
  const state = useSyncExternalStore(signIn.subscribe, signIn.get, () => START);
  const { step, problem, problems, busy } = state;
  const ready = useSyncExternalStore(neverChanges, inBrowser, onServer);
  const [now, setNow] = useState(0);
  const [waited, setWaited] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    signIn.askName(settings.askName && signUp === 'open');
  }, [signIn, settings.askName, signUp]);

  // An email typed before the page's script ran is kept.
  useLayoutEffect(() => {
    const typed = emailRef.current?.value;

    if (typed && signIn.get().step === 'email' && !signIn.get().email) {
      signIn.type('email', typed);
    }
  }, [signIn]);

  useEffect(() => {
    const adopt = () => signIn.adopt();
    window.addEventListener('storage', adopt);

    return () => window.removeEventListener('storage', adopt);
  }, [signIn]);

  // The code step's clock: when a new code may be asked for, and when this one has run out.
  useEffect(() => {
    if (step !== 'code') {
      return;
    }

    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [step, state.sentAt, state.nextCodeAt]);

  // Signed in, here or already: on to the next page.
  const signedIn = Boolean(session.data);
  const next = pageAfter(search.get('next'), settings.home);

  useEffect(() => {
    if (signedIn && !busy && step !== 'name') {
      navigate(next, { replace: true });
    }
  }, [signedIn, busy, step, next, navigate]);

  useEffect(() => {
    if (step !== 'signed-in' || signedIn) {
      return;
    }

    const timer = setTimeout(() => signIn.notKept(), SETTLE_MS);

    return () => clearTimeout(timer);
  }, [step, signedIn, signIn]);

  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), SETTLE_MS);

    return () => clearTimeout(timer);
  }, []);

  // The server couldn't read whether sign-up is open: ask it again, twice at most.
  const asked = useRef(0);
  const { revalidate } = revalidator;

  useEffect(() => {
    if (signUp !== 'unknown' || asked.current >= 2) {
      return;
    }

    const timer = setTimeout(
      () => {
        asked.current += 1;
        void revalidate();
      },
      asked.current === 0 ? 1000 : 4000,
    );

    return () => clearTimeout(timer);
  }, [signUp, revalidate, revalidator.state]);

  // The field to type in next: after a step the person took, and after a problem.
  const shown = useRef<{ step: Step; problems: number; sentAt: number } | null>(null);

  useEffect(() => {
    const before = shown.current;
    shown.current = { step, problems, sentAt: state.sentAt };

    if (
      !ready ||
      !before ||
      step === 'signed-in' ||
      (before.step === step && before.problems === problems && before.sentAt === state.sentAt)
    ) {
      return;
    }

    const fields = { email: emailRef, code: codeRef, password: passwordRef, name: nameRef };
    const field = problem === 'email-invalid' ? emailRef : fields[FIELD_OF[step]];
    field.current?.focus();

    if (problem === 'code-wrong') {
      field.current?.select();
    }
  }, [ready, step, problem, problems, state.sentAt]);

  const moment =
    step === 'signed-in' ||
    (signedIn && step !== 'name') ||
    (maybeSignedIn && step === 'email' && session.isPending && !waited);
  const dead = now > 0 ? deadCode(state, now) : null;
  // A code that ran out says so over "that code didn't work"; a failed send says its own words.
  const saying =
    problem === null || problem === 'code-wrong' || problem === 'code-short'
      ? (dead ?? problem)
      : problem;
  const left = step === 'code' && now > 0 ? Math.ceil((state.nextCodeAt - now) / 1000) : 0;
  const nextCodeIn = Math.min(Math.max(0, left), LIMITED_MS / 1000);
  const described = saying ? `${HINT_ID} ${PROBLEM_ID}` : HINT_ID;
  const field = (wrong: boolean) => ({
    'aria-describedby': described,
    'aria-invalid': wrong || undefined,
    readOnly: busy,
  });

  return {
    step: (moment ? 'moment' : step) as SignInStep,
    signUp,
    email: state.email,
    /** What to say went wrong, or null; `triesLeft` goes with `code-wrong`. */
    problem: saying,
    triesLeft: CODE_TRIES - state.tries,
    busy,
    /** A newer code was sent. */
    sentAgain: state.sentAgain,
    /** Seconds until another code may be asked for. */
    nextCodeIn,
    /** The code can no longer work, so the one thing to do is ask for a new one. */
    needsNewCode: dead !== null,
    passwordOffered: settings.password,

    form: {
      method: 'post' as const,
      noValidate: true,
      onSubmit(event: React.FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const typed = new FormData(event.currentTarget);
        const value = (name: string) => {
          const found = typed.get(name);

          return typeof found === 'string' ? found : undefined;
        };
        void signIn.submit({
          email: value('email'),
          code: value('code'),
          password: value('password'),
          name: value('name'),
        });
      },
    },
    submit: { type: 'submit' as const, disabled: !ready || busy, 'aria-busy': busy || undefined },

    emailLabel: { htmlFor: 'sign-in-email' },
    emailField: {
      ref: emailRef,
      id: 'sign-in-email',
      name: 'email',
      type: 'email',
      autoComplete: step === 'password' ? 'username' : 'email',
      autoCapitalize: 'none',
      spellCheck: false,
      required: true,
      value: state.email,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
        signIn.type('email', event.target.value),
      ...field(problem === 'email-invalid'),
    },
    codeLabel: { htmlFor: 'sign-in-code' },
    codeField: {
      ref: codeRef,
      id: 'sign-in-code',
      name: 'code',
      type: 'text',
      inputMode: 'numeric' as const,
      autoComplete: 'one-time-code',
      required: true,
      value: state.code,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => signIn.typeCode(event.target.value),
      onPaste(event: React.ClipboardEvent<HTMLInputElement>) {
        const code = digitsIn(event.clipboardData.getData('text'));

        // A whole code replaces what was typed; anything else is pasted where the cursor is.
        if (code.length === CODE_LENGTH && !busy) {
          event.preventDefault();
          signIn.typeCode(code);
        }
      },
      ...field(saying === 'code-wrong' || saying === 'code-short' || dead !== null),
    },
    passwordLabel: { htmlFor: 'sign-in-password' },
    passwordField: {
      ref: passwordRef,
      id: 'sign-in-password',
      name: 'password',
      type: 'password',
      autoComplete: 'current-password',
      required: true,
      value: state.password,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
        signIn.type('password', event.target.value),
      ...field(problem === 'password-wrong'),
    },
    nameLabel: { htmlFor: 'sign-in-name' },
    nameField: {
      ref: nameRef,
      id: 'sign-in-name',
      name: 'name',
      type: 'text',
      autoComplete: 'name',
      maxLength: 80,
      value: state.name,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
        signIn.type('name', event.target.value),
      ...field(false),
    },

    /** The sentence that says what this step is for, and the one that says what went wrong. */
    hint: { id: HINT_ID },
    problemLine: { id: PROBLEM_ID, role: 'alert' as const },
    /** Always on the page in the code step, empty until there is something to say. */
    statusLine: { role: 'status' as const },

    sendAgain: {
      type: 'button' as const,
      onClick: () => void signIn.sendAgain(),
      'aria-disabled': nextCodeIn > 0 || busy || undefined,
    },
    changeEmail: { type: 'button' as const, onClick: () => signIn.go('email') },
    usePassword: { type: 'button' as const, onClick: () => signIn.go('password') },
    useCode: { type: 'button' as const, onClick: () => signIn.go('email') },
    skipName: { type: 'button' as const, onClick: () => signIn.skipName() },
  };
}

export type SignInFlow = ReturnType<typeof useSignIn>;
