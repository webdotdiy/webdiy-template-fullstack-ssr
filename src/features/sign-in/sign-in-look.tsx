import type { SignInFlow, SignInProblem, SignInSettings } from './sign-in-logic';
import { CODE_MINUTES } from './sign-in-logic';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/cn';

/*
 * The sign-in page's look, words and settings: the file to change. Give it the
 * app's name or logo, layout, pictures and voice; its colours, corners and type
 * come from src/index.css and src/components/ui/ like every other page's.
 *
 * How it works is in sign-in-logic.ts, which stays as it is. So keep, whatever
 * the design:
 *   - each step (email, code, password, name, moment) and each `{...flow.x}`
 *     on its element, which carry the values, labels and keyboards;
 *   - one field for the code, never six boxes: a phone fills in one field, and
 *     a screen reader reads one;
 *   - the problem line, the status line (on the page even while it is empty, so
 *     a screen reader hears it change) and "Send a new code";
 *   - words that hold for everyone while sign-up is closed: never say that an
 *     address has, or doesn't have, an account.
 */

export const SIGN_IN: SignInSettings & { whoToAsk: string } = {
  /** Where people land after signing in. */
  home: '/',
  /** true only for an app whose people already have passwords. */
  password: false,
  /** Ask someone new for their name, once, when their first code lets them in; they can skip it. */
  askName: true,
  /** Who adds people while sign-up is closed: the owner's name, or a shop's address if the person gave one. */
  whoToAsk: 'the person who runs this app',
};

/** "6-digit" that never breaks across two lines at its hyphen. */
const SIX_DIGIT = '6\u2011digit';

/** The words for each sign-up setting: open to anyone, closed to people added, or not known just now. */
const BY_SIGN_UP = {
  open: {
    title: 'Sign in or sign up',
    emailHint: `Enter your email and we’ll send you a ${SIX_DIGIT} code. If you’re new, the code makes your account.`,
    emailNote: null,
    codeHint: (email: string) =>
      `We sent a ${SIX_DIGIT} code to ${email}. It works for ${CODE_MINUTES} minutes.`,
    codeNote: 'No email? Look in your spam folder.',
    sentAgain: 'We sent a new code. Only the newest one works.',
  },
  closed: {
    title: 'Sign in',
    emailHint: `Enter your email and we’ll send you a ${SIX_DIGIT} code.`,
    emailNote: `Only people who have been added can sign in. To be added, ask ${SIGN_IN.whoToAsk}.`,
    codeHint: (email: string) =>
      `If you can sign in with ${email}, a ${SIX_DIGIT} code is on its way. It works for ${CODE_MINUTES} minutes.`,
    codeNote: `No email? Look in your spam folder, or ask ${SIGN_IN.whoToAsk} if you’ve been added.`,
    sentAgain:
      'If you can sign in with this email, a new code is on its way. Only the newest one works.',
  },
  unknown: {
    title: 'Sign in',
    emailHint: `Enter your email and we’ll send you a ${SIX_DIGIT} code.`,
    emailNote: `New here and no code comes? Ask ${SIGN_IN.whoToAsk} to add you.`,
    codeHint: (email: string) =>
      `If you can sign in with ${email}, a ${SIX_DIGIT} code is on its way. It works for ${CODE_MINUTES} minutes.`,
    codeNote: `No email? Look in your spam folder, or ask ${SIGN_IN.whoToAsk} to add you.`,
    sentAgain:
      'If you can sign in with this email, a new code is on its way. Only the newest one works.',
  },
};

const PROBLEMS: Record<SignInProblem, string | ((triesLeft: number) => string)> = {
  'email-invalid': 'That doesn’t look like an email address. Check it and try again.',
  'code-short': 'Type all 6 digits of the code.',
  'code-wrong': (triesLeft) =>
    `That code didn’t work. Check your newest email and try again. ${triesLeft === 1 ? '1 try' : `${triesLeft} tries`} left.`,
  'code-used-up': 'That code was tried too many times. Send a new one.',
  'code-expired': 'That code has run out. Send a new one.',
  'password-wrong': 'That email and password don’t match. Try again, or use a code instead.',
  'password-unconfirmed':
    'Your email isn’t confirmed yet. Use a code instead, and that confirms it.',
  'too-many': 'Too many tries in a short time. Wait a minute, then try again.',
  blocked: `This account can’t sign in. Ask ${SIGN_IN.whoToAsk}.`,
  offline: 'We couldn’t connect. Check your internet connection and try again.',
  'not-kept':
    'Your browser didn’t keep you signed in. Allow cookies for this page, or open it in its own tab, then try again.',
  slow: 'We couldn’t finish signing you in yet. Check your internet connection. This page keeps trying.',
  failed: 'Something went wrong on our side. Try again in a minute.',
};

export const SIGN_IN_PAGE_TITLE = 'Sign in';

export function SignInLook({ flow }: { flow: SignInFlow }) {
  const words = BY_SIGN_UP[flow.signUp];

  if (flow.step === 'moment') {
    return (
      <Frame>
        <p role="status" className="py-6 text-center text-muted-foreground">
          One moment…
        </p>
        <Problem flow={flow} />
      </Frame>
    );
  }

  if (flow.step === 'code') {
    return (
      <Frame title="Check your email">
        <p {...flow.hint} className="mt-2 wrap-anywhere text-muted-foreground">
          {words.codeHint(flow.email)}
        </p>
        <form {...flow.form} className="mt-6 grid gap-4">
          <div className="grid gap-2">
            <label {...flow.codeLabel} className="text-sm font-medium">
              6-digit code
            </label>
            <Input
              {...flow.codeField}
              className="h-14 text-center font-mono text-2xl tracking-[0.35em]"
            />
          </div>
          <Problem flow={flow} />
          <p {...flow.statusLine} className="text-sm text-muted-foreground empty:sr-only">
            {flow.sentAgain ? words.sentAgain : null}
          </p>
          {flow.needsNewCode ? null : (
            <Button {...flow.submit} size="lg" className="w-full">
              {flow.busy ? 'Checking…' : 'Sign in'}
            </Button>
          )}
          <Button
            {...flow.sendAgain}
            size="lg"
            variant={flow.needsNewCode ? 'default' : 'outline'}
            className="w-full tabular-nums aria-disabled:cursor-default aria-disabled:opacity-60"
          >
            {flow.nextCodeIn > 0 ? `Send a new code in ${flow.nextCodeIn} s` : 'Send a new code'}
          </Button>
        </form>
        <p className="mt-6 text-sm text-muted-foreground">{words.codeNote}</p>
        <TextButton {...flow.changeEmail}>Use a different email</TextButton>
      </Frame>
    );
  }

  if (flow.step === 'name') {
    return (
      <Frame title="What’s your name?">
        <p {...flow.hint} className="mt-2 text-muted-foreground">
          You’re in. Add your name if you’d like the app to use it.
        </p>
        <form {...flow.form} className="mt-6 grid gap-4">
          <div className="grid gap-2">
            <label {...flow.nameLabel} className="text-sm font-medium">
              Name (optional)
            </label>
            <Input {...flow.nameField} className="h-12 text-base" />
          </div>
          <Problem flow={flow} />
          <Button {...flow.submit} size="lg" className="w-full">
            {flow.busy ? 'Saving…' : 'Continue'}
          </Button>
        </form>
        <TextButton {...flow.skipName}>Skip</TextButton>
      </Frame>
    );
  }

  const withPassword = flow.step === 'password';

  return (
    <Frame title={withPassword ? 'Sign in' : words.title}>
      <p {...flow.hint} className="mt-2 text-muted-foreground">
        {withPassword ? 'Enter your email and password.' : words.emailHint}
      </p>
      <form {...flow.form} className="mt-6 grid gap-4">
        <div className="grid gap-2">
          <label {...flow.emailLabel} className="text-sm font-medium">
            Email
          </label>
          <Input {...flow.emailField} className="h-12 text-base" />
        </div>
        {withPassword ? (
          <div className="grid gap-2">
            <label {...flow.passwordLabel} className="text-sm font-medium">
              Password
            </label>
            <Input {...flow.passwordField} className="h-12 text-base" />
          </div>
        ) : null}
        <Problem flow={flow} />
        <Button {...flow.submit} size="lg" className="w-full">
          {withPassword
            ? flow.busy
              ? 'Signing in…'
              : 'Sign in'
            : flow.busy
              ? 'Sending…'
              : 'Email me a code'}
        </Button>
      </form>
      {withPassword ? (
        <TextButton {...flow.useCode}>Use a code instead</TextButton>
      ) : flow.passwordOffered ? (
        <TextButton {...flow.usePassword}>Use a password instead</TextButton>
      ) : null}
      {words.emailNote ? (
        <p className="mt-6 text-sm text-muted-foreground">{words.emailNote}</p>
      ) : null}
    </Frame>
  );
}

/** Around every step: the place for the app's name or logo, and its layout. */
function Frame({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <main className="grid min-h-dvh grid-cols-1 place-items-center bg-background px-4 py-10 text-foreground">
      <Card className="w-full max-w-md p-6 sm:p-8">
        {title ? <h1 className="text-2xl font-semibold tracking-tight">{title}</h1> : null}
        {children}
      </Card>
    </main>
  );
}

function Problem({ flow }: { flow: SignInFlow }) {
  if (!flow.problem) {
    return null;
  }

  const words = PROBLEMS[flow.problem];

  return (
    <p {...flow.problemLine} className="text-sm font-medium text-destructive">
      {typeof words === 'string' ? words : words(flow.triesLeft)}
    </p>
  );
}

function TextButton({ className, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <Button
      variant="link"
      className={cn('mt-2 px-0 aria-disabled:cursor-default aria-disabled:opacity-60', className)}
      {...props}
    />
  );
}
