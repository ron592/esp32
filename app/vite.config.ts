import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import basicSsl from '@vitejs/plugin-basic-ssl';

// Web Bluetooth only works in a secure context. `localhost` already counts as
// secure; `--mode https` adds a self-signed certificate so a phone on the same
// LAN can open the dev server over HTTPS.
export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === 'https' ? [basicSsl()] : [])],
  base: './',
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
}));
