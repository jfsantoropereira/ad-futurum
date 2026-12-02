import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root: root + 'client',
  publicDir: root + 'client/public',
  resolve: { alias: { '@shared': root + 'shared' } },
  server: { fs: { allow: [root] }, allowedHosts: true },
  build: {
    outDir: root + 'dist',
    // Keep old hashed files: tabs opened before a deploy still need their chunks.
    emptyOutDir: false,
    target: 'es2022',
    rollupOptions: { input: { main: root + 'client/index.html', render: root + 'client/render.html' } },
  },
});
