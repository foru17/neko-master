import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  base: '/neko-lite/original/',
  plugins: [tailwindcss()],
  resolve: { alias: {
    '@neko-master/shared': fileURLToPath(new URL('./src/shared/index.ts', import.meta.url)),
    '@': fileURLToPath(new URL('./src', import.meta.url)),
    'next-intl': 'use-intl',
    'next-themes': fileURLToPath(new URL('./src/lib/router-theme.ts', import.meta.url))
  }},
  esbuild: { jsx: 'automatic' },
  build: { outDir: 'dist', sourcemap: false }
});
