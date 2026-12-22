import { type RouteConfig, index, route } from '@react-router/dev/routes';

/*
 * Every page of the app, in one list. Add a page with
 *   route('about', 'routes/about.tsx'),
 * and nested pages with layout() and prefix() from '@react-router/dev/routes'.
 * A path no route matches answers 404 through root.tsx's ErrorBoundary.
 *
 * Keep the sign-in line in an app people sign in to: that page is finished (its
 * look is in src/features/sign-in/sign-in-look.tsx).
 */
export default [
  index('routes/home.tsx'),
  route('sign-in', 'routes/sign-in.tsx'),
] satisfies RouteConfig;
