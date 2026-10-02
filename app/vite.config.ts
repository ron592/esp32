import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// In production the controller serves this app itself over HTTPS, so the API
// is same-origin. For development against a real controller on the LAN:
//
//   NODE_EXTRA_CA_CERTS=irrig-ca.crt DEVICE=https://irrig-a1b2c3.local npm run dev
//
// The proxy verifies the controller's certificate against its own CA (the
// file downloaded during Wi-Fi setup); certificate checks are never disabled.
declare const process: { env: Record<string, string | undefined> };
const device = process.env.DEVICE;

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    cssCodeSplit: false,
    // Fonts stay separate files: the browser fetches only the subsets a page
    // uses (Hebrew, Latin) and caches them, instead of every subset inlined in CSS.
    assetsInlineLimit: 0,
    // Short names: the controller's LittleFS limits path components to 31 characters.
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[hash:12].js',
        chunkFileNames: 'assets/[hash:12].js',
        assetFileNames: 'assets/[hash:12][extname]',
      },
    },
  },
  server: device ? { proxy: { '/api': { target: device, changeOrigin: true, secure: true } } } : undefined,
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
