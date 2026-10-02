// The REAL browser transport (fetch → POST /api/rpc with a bearer token,
// polling) in headless Chrome, against a local HTTP server that wraps the
// SIMULATED controller. It checks the architecture's first milestone — one
// authenticated status request and one watering command — through the same
// code path a phone uses. No ESP32, router or phone is involved: the server is
// Node + SimController, not the firmware.
//
//   npm run build && npm run e2e:wifi

import { readFileSync, existsSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer as createVite } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, '..', 'dist');
const vite = await createVite({ root: join(here, '..'), server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
const { SimController, MemoryStorage } = await vite.ssrLoadModule('/src/sim/SimController.ts');

const sim = new SimController(
  { deviceId: 'E2E001', host: 'irrig-e2e001', setupCode: 'k7qm4rtx2pab', model: 'sim', fw: '2.0.0', zones: 3, maxConcurrent: 1, maxSchedules: 8, maxRunS: 3600, sensors: [] },
  new MemoryStorage(),
);
sim.start();

const seen = [];
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
const server = createHttpServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/rpc') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
      const op = (() => {
        try {
          return JSON.parse(body).op;
        } catch {
          return '?';
        }
      })();
      seen.push({ op, authed: !!token });
      const answer = sim.handleRpc(body, token, req.socket.remoteAddress);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(answer ?? '');
    });
    return;
  }
  const path = join(dist, req.url === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]));
  if (!path.startsWith(dist) || !existsSync(path)) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': types[extname(path)] ?? 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((resolve) => server.listen(4184, 'localhost', resolve));

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'he-IL' })).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const tap = (name, options = {}) => page.getByRole('button', { name, ...options }).first().click();
const see = (text) => page.getByText(text).first().waitFor({ timeout: 30000 });

try {
  await page.goto('http://localhost:4184/');
  await tap('רישום הטלפון בבקר הזה');
  await tap('התחברות לבקר');
  await see('אישור בעלות על הבקר');
  await page.locator('#setup-code').fill('k7qm4rtx2pab');
  await tap('אישור בעלות', { exact: true });
  await see('פרטי מערכת ההשקיה');
  await page.getByPlaceholder('למשל: גינה קדמית').fill('בדיקה');
  await tap('שמירת המערכת');
  await tap('כניסה לאפליקציה');
  await see('ההשקיה שלי');

  // Milestone 1: an authenticated status request.
  const before = seen.length;
  await page.waitForTimeout(4500);
  const polls = seen.slice(before).filter((s) => s.op === 'state.get');
  if (!polls.length || !polls.every((s) => s.authed)) throw new Error('expected authenticated state.get polls');
  console.log(`ok   ${polls.length} authenticated status polls in 4.5 s`);

  // Milestone 2: a watering command, shown only after the controller's answer.
  await page.locator('.list-btn').first().click();
  await page.locator('.zone-btn:not(.stop)').first().click();
  await tap('1 דק׳').catch(() => tap(/דק׳/));
  await tap(/התחלת השקיה/);
  await see(/הבקר אישר/);
  if (!sim.valves[0]) throw new Error('valve 0 should be open on the controller');
  if (!seen.some((s) => s.op === 'zone.start' && s.authed)) throw new Error('zone.start must carry the session token');
  console.log('ok   zone.start confirmed by the controller, valve 0 open');
  await page.locator('.zone-btn.stop').first().click();
  await see(/נסגר/);
  if (sim.valves[0]) throw new Error('valve 0 should be closed');
  console.log('ok   zone.stop confirmed, valve 0 closed');

  // A restarted controller: the next poll gets SESSION_EXPIRED and the app signs in again.
  sim.powerCycle();
  await page.waitForTimeout(6000);
  const relogin = seen.slice(-12).map((s) => s.op);
  if (!relogin.includes('auth')) throw new Error('expected a new auth after the controller restart: ' + relogin.join(','));
  console.log('ok   re-authenticated after the simulated controller restart');

  if (errors.length) throw new Error('page errors:\n' + errors.join('\n'));
  console.log('\nBrowser transport check passed. Simulated controller behind a local HTTP server — not the ESP32 firmware, not a phone.');
} finally {
  await browser.close();
  server.close();
  await vite.close();
  sim.stop();
}
