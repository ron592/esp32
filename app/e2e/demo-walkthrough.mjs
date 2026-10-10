// UI walkthrough in DEMO MODE (simulated controller — no physical ESP32).
// Serves the production build, drives it in headless Chrome at phone size and
// fails if an expected screen or message does not appear.
//
//   npm run build && npm run e2e
//
// Needs Google Chrome installed (playwright-core uses the system browser).
// Screenshots are written to app/e2e/screenshots/.

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const shots = join(here, 'screenshots');
mkdirSync(shots, { recursive: true });

const server = await preview({ root: join(here, '..'), preview: { port: 4183, strictPort: true } });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'he-IL' });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => m.type() === 'error' && errors.push('console: ' + m.text()));

let step = 0;
const shot = async (name) => {
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(shots, `${String(++step).padStart(2, '0')}-${name}.png`) });
  console.log('ok', name);
};
const tap = (name, options = {}) => page.getByRole('button', { name, ...options }).first().click();
const see = (text, timeout = 30000) => page.getByText(text).first().waitFor({ timeout });
const wateringCard = () => page.locator('.card-title', { hasText: 'משקה כרגע' }).waitFor({ timeout: 30000 });
const scrollTo = (y) => page.evaluate((top) => document.querySelector('.screen').scrollTo(0, top), y);
const navTab = (index) => page.locator('.nav button').nth(index).click();

try {
  await page.goto('http://localhost:4183/');
  await see('רישום הטלפון בבקר הזה');
  await shot('welcome');

  // Registration: contact → confirm ownership (button window + setup code) → name → done
  await tap('כניסה למצב הדגמה');
  await shot('pair-intro');
  await tap('חיבור לבקר ההדגמה');
  await see('אישור בעלות על הבקר');
  await see('חלון הצימוד פתוח');
  await page.locator('#setup-code').fill('wrongcode123');
  await tap('אישור בעלות', { exact: true });
  await see('הקוד אינו נכון');
  await page.locator('#setup-code').fill('demo4demo4de');
  await shot('pair-claim');
  await tap('אישור בעלות', { exact: true });
  await see('פרטי מערכת ההשקיה');
  await page.getByPlaceholder('למשל: גינה קדמית').fill('גינה קדמית');
  await page.getByPlaceholder('למשל: חצר קדמית').fill('חצר קדמית');
  await shot('pair-details');
  await tap('שמירת המערכת');
  await see('מערכת ההשקיה מחוברת ומוכנה');
  await tap('כניסה לאפליקציה');
  await see('ההשקיה שלי');
  await see('ההשקיה הבאה');
  await shot('home');

  // Manual watering: duration first, success only after the controller's answer
  await page.locator('.list-btn').first().click();
  await see('עצירת כל ההשקיה');
  await shot('system');
  await page.locator('.zone-btn:not(.stop)').first().click();
  await shot('duration-sheet');
  await tap('15 דק׳');
  await tap(/התחלת השקיה/);
  await see(/משקה · נותרו/);
  await see(/הבקר אישר/);
  await shot('system-watering');

  // Hardware concurrency: a second zone is refused by the controller
  await page.locator('.zone-btn:not(.stop)').nth(1).click();
  await tap(/התחלת השקיה/);
  await see(/אזור אחר משקה/);
  await shot('busy-refused');
  await page.goBack();
  await wateringCard();
  await shot('home-watering');

  // Schedules: conflict is blocked, a valid schedule is stored on the controller
  await navTab(2);
  await see('השקיית בוקר');
  await shot('schedules');
  await tap('תזמון חדש');
  await page.getByPlaceholder('למשל: השקיית בוקר').fill('דשא ערב');
  await page.locator('.opt').nth(2).click();
  await page.locator('input[type=time]').fill('06:40');
  await shot('schedule-form');
  await tap('שמירת התזמון בבקר');
  await see('התזמון מתנגש בתזמון אחר');
  await shot('schedule-conflict');
  await tap('הבנתי');
  await page.locator('input[type=time]').fill('19:30');
  await tap('שמירת התזמון בבקר');
  await see('התזמון נשמר בבקר');
  await see('דשא ערב');
  await shot('schedule-saved');

  await navTab(3);
  await see('שעון הבקר');
  await see('משך הפולס לפתיחה ולסגירה');
  await shot('settings');

  // Router restart: the controller is unreachable for a while, then its real state is read
  // (watering continued on the controller)
  await navTab(0);
  await tap('תרחישים');
  await shot('demo-panel');
  await tap(/אתחול הנתב/);
  await see(/מתחברת מחדש/);
  await see(/הבקר לא עונה ברשת/);
  await shot('reconnecting');
  await wateringCard();
  await shot('reconnected');

  // Controller not on the network: "unreachable" is never shown as "watering stopped",
  // the data is marked not current and commands are refused
  await tap('תרחישים');
  await tap(/הבקר לא זמין ברשת/);
  await tap('סגירה');
  await see(/מתחברת מחדש/);
  await see(/המידע שמוצג אינו עדכני/);
  await shot('unreachable-home');
  await page.locator('.list-btn').first().click();
  await see('לא מקוון');
  if (await page.locator('.zone-btn:not([disabled])').count()) throw new Error('zone buttons must be disabled while unreachable');
  await shot('unreachable-system');
  await page.goBack();

  // Back on the network: reconnects by itself, stop all (confirmed)
  await tap('תרחישים');
  await tap(/הבקר לא זמין ברשת/);
  await tap('סגירה');
  await wateringCard();
  await tap('עצירת כל ההשקיה');
  await see('הבקר אישר: כל האזורים סגורים');
  await shot('stopped-all');

  // A command that never arrives: pending, then "not confirmed" — never shown as watering
  await page.locator('.list-btn').first().click();
  await tap('תרחישים');
  await tap('הפקודה הבאה לא תגיע לבקר');
  await page.locator('.zone-btn:not(.stop)').first().click();
  await tap(/התחלת השקיה/);
  await see(/ממתין לאישור פתיחה/);
  await shot('pending');
  await see(/הפקודה לא אושרה על ידי הבקר/);
  if (await page.getByText(/משקה · נותרו/).count()) throw new Error('unconfirmed start must not be shown as watering');
  await shot('unconfirmed');
  await tap('הבנתי');

  // Power cut on the controller: valves closed, clock lost, then re-synced on reconnect
  await page.locator('.zone-btn:not(.stop)').first().click();
  await tap(/התחלת השקיה/);
  await see(/משקה · נותרו/);
  await tap('תרחישים');
  await tap('הפסקת חשמל בבקר (אתחול)');
  // The restarted controller has no sessions: the app signs in again, syncs the
  // clock and shows the real state — all valves closed.
  await page.getByText(/משקה · נותרו/).first().waitFor({ state: 'detached', timeout: 30000 });
  await page.getByText('מחוברת', { exact: true }).first().waitFor({ timeout: 30000 });
  await shot('after-power-cut');

  // Automation settings exist because the demo hardware reports soil sensors
  await page.getByRole('button', { name: /הגדרות אוטומציה/ }).first().click();
  await see('השקיה אוטומטית לפי חיישן');
  await shot('automation');
  await page.goBack();
  await page.goBack();

  // An expired session is renewed in the background; the app stays connected
  await tap('תרחישים');
  await tap('תוקף ההתחברות פג');
  await page.waitForTimeout(3000);
  await page.getByText('מחוברת', { exact: true }).first().waitFor({ timeout: 30000 });

  // Wi-Fi setup wizard against the simulated provisioning manager (Security 1)
  await tap('תרחישים');
  await tap('הדגמת הגדרת ה־Wi‑Fi');
  await see('הגדרת ה־Wi‑Fi של הבקר');
  await page.locator('#setup-pop').fill('wrongcode123');
  await tap('התחברות מאובטחת לבקר');
  await see('הקוד אינו תואם לבקר הזה');
  await page.locator('#setup-pop').fill('demo4demo4de');
  await shot('setup-intro');
  await tap('התחברות מאובטחת לבקר');
  await see('בחירת הרשת הביתית');
  await see('HomeNet-5G');
  await see('אבטחה לא נתמכת — נדרשת WPA2 או WPA3');
  await shot('setup-networks');
  await page.locator('.list-btn', { hasText: /^HomeNet/ }).first().click();
  await page.locator('#setup-pass').fill('wrong password');
  await tap('חיבור הבקר לרשת');
  await see('הסיסמה שגויה');
  await shot('setup-wrong-password');
  await page.locator('#setup-pass').fill('correct horse');
  await tap('חיבור הבקר לרשת');
  await see('הבקר מחובר לרשת הביתית');
  await see('התקנת תעודת האבטחה של הבקר');
  await shot('setup-joined');
  await tap(/פתיחת irrig-demo01\.local/);
  // This phone already owns the demo controller, so it connects straight away.
  await see('מערכת ההשקיה מחוברת ומוכנה');
  await shot('setup-done');
  await tap('כניסה לאפליקציה');

  // English / left-to-right
  await page.locator('.nav button').nth(3).waitFor({ timeout: 30000 });
  await navTab(3);
  await tap('English');
  await navTab(0);
  await see('My irrigation');
  if ((await page.locator('.app').getAttribute('dir')) !== 'ltr') throw new Error('English must switch to LTR');
  await shot('home-english');

  if (errors.length) throw new Error('page errors:\n' + errors.join('\n'));
  console.log(`\nDemo-mode walkthrough passed (${step} screens). Simulated controller only — not a hardware test.`);
} catch (err) {
  await page.screenshot({ path: join(shots, 'FAILED.png') }).catch(() => undefined);
  throw err;
} finally {
  await browser.close();
  await new Promise((resolve) => server.httpServer.close(resolve));
}
