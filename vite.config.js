import { defineConfig } from 'vite';

// Relative base so the build works from any folder or sub-path
// (GitHub Pages, Netlify, a USB stick, etc.).
export default defineConfig({
  base: './',
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
});
