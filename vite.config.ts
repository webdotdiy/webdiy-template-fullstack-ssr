import path from 'node:path';
import { defineConfig } from '@webdiy/starter-vite-preset';
import { reactRouter } from '@react-router/dev/vite';
import tailwindcss from '@tailwindcss/vite';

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
     * The template's browser dependencies, pre-bundled when the sandbox image
     * is built, so a project's first page load finds them ready instead of
     * re-bundling every dependency and reloading the page.
     */
    optimizeDeps: {
      include: [
        'react-router',
        'react-router/dom',
        '@tanstack/react-query',
        'react-hook-form',
        '@hookform/resolvers/zod',
        'zod',
        'motion/react',
        'lucide-react',
        'clsx',
        'tailwind-merge',
        'class-variance-authority',
        'hono/client',
        '@neondatabase/neon-js/auth',
        '@neondatabase/neon-js/auth/react',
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
      ],
    },
  },
  { cloudflare: { viteEnvironment: { name: 'ssr' }, inspectorPort: false } },
);
