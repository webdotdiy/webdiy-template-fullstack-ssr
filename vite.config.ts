import path from 'node:path';
import { defineConfig } from '@webdiy/starter-vite-preset';
import { reactRouter } from '@react-router/dev/vite';
import tailwindcss from '@tailwindcss/vite';

/** What a page's components import, in the browser and in the server's render of the same page. */
const pageLibraries = [
  'react-router',
  '@tanstack/react-query',
  'react-hook-form',
  '@hookform/resolvers/zod',
  'zod',
  'motion/react',
  'lucide-react',
  'clsx',
  'tailwind-merge',
  'class-variance-authority',
  '@neondatabase/neon-js/auth',
  '@neondatabase/neon-js/auth/react/adapters',
  '@neondatabase/postgrest-js',
  '@radix-ui/react-accordion',
  '@radix-ui/react-alert-dialog',
  '@radix-ui/react-avatar',
  '@radix-ui/react-checkbox',
  '@radix-ui/react-dialog',
  '@radix-ui/react-dropdown-menu',
  '@radix-ui/react-label',
  '@radix-ui/react-popover',
  '@radix-ui/react-scroll-area',
  '@radix-ui/react-select',
  '@radix-ui/react-separator',
  '@radix-ui/react-slot',
  '@radix-ui/react-switch',
  '@radix-ui/react-tabs',
  '@radix-ui/react-toast',
  '@radix-ui/react-tooltip',
];

/*
 * Server-rendered template: React Router framework mode + Hono on Cloudflare
 * Workers.
 *
 * `defineConfig` from @webdiy/starter-vite-preset registers
 * `@cloudflare/vite-plugin` and enforces the WebDIY preview invariants (any
 * Host accepted, a fixed port, and the hot-update settings the preview needs).
 * Do NOT swap this import for vite's own `defineConfig` — the preview will
 * break. `viteEnvironment: { name: 'ssr' }` runs the Worker as the Vite
 * environment React Router renders pages in.
 */
export default defineConfig(
  {
    plugins: [tailwindcss(), reactRouter()],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, './src'),
      },
    },
    /*
     * The template's dependencies, pre-bundled when the sandbox image is built,
     * for the browser and for the server that renders the pages. A project's
     * first page load then finds them ready. A library met only while a page
     * renders makes the dev server bundle again: the browser reloads the page,
     * and that one server render runs with two copies of React and fails. Add
     * a library many pages use here, and take one out when you remove it from
     * package.json, or each start logs that it could not be resolved.
     */
    optimizeDeps: {
      include: [
        ...pageLibraries,
        'react-router/dom',
        'hono/client',
        '@neondatabase/neon-js/auth/react',
      ],
    },
    environments: {
      ssr: { optimizeDeps: { include: pageLibraries } },
    },
  },
  { cloudflare: { viteEnvironment: { name: 'ssr' }, inspectorPort: false } },
);
