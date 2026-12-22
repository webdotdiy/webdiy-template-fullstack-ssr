import { data } from 'react-router';
import type { Route } from './+types/sign-in';
import { useSignIn } from '@/features/sign-in/sign-in-logic';
import { SIGN_IN, SIGN_IN_PAGE_TITLE, SignInLook } from '@/features/sign-in/sign-in-look';
import { neonAuthEnabled } from '@/lib/neon-auth';
import { readSignUp } from '@/server/neon-auth/sign-up';
import { carriesSignInCookie } from '@/server/same-origin';

/*
 * The app's sign-in page, finished: it signs people in, and signs new people up
 * while sign-up is open. Restyle it and reword it in
 * src/features/sign-in/sign-in-look.tsx; leave this file and sign-in-logic.ts as
 * they are, and send people here with the path signInPath() gives. Until the
 * project's database is turned on it answers 404.
 */
export async function loader({ request }: Route.LoaderArgs) {
  if (!neonAuthEnabled) {
    throw data(null, { status: 404 });
  }

  return { signUp: await readSignUp(request), maybeSignedIn: carriesSignInCookie(request) };
}

export const meta: Route.MetaFunction = () => [
  { title: SIGN_IN_PAGE_TITLE },
  { name: 'robots', content: 'noindex' },
];

export default function SignIn({ loaderData }: Route.ComponentProps) {
  return <SignInLook flow={useSignIn(loaderData, SIGN_IN)} />;
}
