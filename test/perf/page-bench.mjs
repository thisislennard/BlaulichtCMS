/**
 * Leistungstest der Oberfläche: lädt wichtige Seiten im echten Browser mit gedrosseltem Netz und Prozessor und misst,
 * wann der Inhalt da ist. Ablauf und Voraussetzungen: test/perf/README.md.
 *
 *   BLAULICHTCMS_URL=http://localhost:7310 PERF_COOKIE='bc_session=…' node test/perf/page-bench.mjs
 *
 * Umgebung: PERF_RUNS (Messungen je Seite, 5), PERF_NET (mbit/s, 10), PERF_RTT (ms, 60), PERF_CPU (Bremsfaktor, 4),
 * PERF_ONLY (RegExp auf Pfade), PERF_OUT (JSON), CHROMIUM_PATH.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const BC = process.env.BLAULICHTCMS_URL ?? 'http://localhost:7310';
const RUNS = Number(process.env.PERF_RUNS ?? 5);
const NET = Number(process.env.PERF_NET ?? 10);
const RTT = Number(process.env.PERF_RTT ?? 60);
const CPU = Number(process.env.PERF_CPU ?? 4);
const ONLY = process.env.PERF_ONLY ? new RegExp(process.env.PERF_ONLY) : null;
if (!process.env.PERF_COOKIE) throw new Error('PERF_COOKIE setzen (Sitzungs-Cookie einer angemeldeten Person)');
const cookies = process.env.PERF_COOKIE.split('; ').map((c) => ({ name: c.split('=')[0], value: c.split('=').slice(1).join('='), url: BC }));
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

/** Adresse und Text, der erst mit den geladenen Daten erscheint (Daten aus seed.sql) */
const PAGES = [
  ['/', 'Freigaben warten auf dich'],
  ['/beitraege', 'Beitrag 1 Verkehrsunfall'],
  ['/freigaben', 'Warnung 3'],
  ['/medien', 'Sammlung 1'],
  ['/medien/dateien', 'IMG_'],
  ['/banner', 'Hinweis 1'],
  ['/einsatzliste', 'Einsatz 1'],
  ['/presse', 'Anfrage 1'],
  ['/kalender', 'Dienst '],
].filter(([p]) => !ONLY || ONLY.test(p));

/** Ausgangsseite für die Klick-Messung: gleicher Bereich, denn die Navigation zeigt nur die Seiten des aktiven Bereichs */
const FROM = { '/freigaben': '/benachrichtigungen', '/presse': '/presse/mitteilungen' };

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
async function newPage() {
  // Ohne Service Worker: gemessen wird der erste Besuch bzw. der Browser-Zwischenspeicher
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'de-DE', serviceWorkers: 'block' });
  await ctx.addCookies(cookies);
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: RTT, downloadThroughput: (NET * 1e6) / 8, uploadThroughput: (NET * 1e6) / 16 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
  let kb = 0;
  cdp.on('Network.loadingFinished', (e) => (kb += e.encodedDataLength / 1024));
  return { ctx, page, bytes: () => kb };
}
const visible = (page, text) => page.waitForFunction((t) => (document.querySelector('main') ?? document.body).innerText.includes(t), text, { polling: 'raf', timeout: 30_000 });

const results = [];
for (const [path, text] of PAGES) {
  const cold = [];
  const warm = [];
  const size = [];
  const shift = [];
  const inApp = [];
  for (let i = 0; i < RUNS; i++) {
    const { ctx, page, bytes } = await newPage();
    let t0 = performance.now();
    await page.goto(BC + path, { waitUntil: 'commit' });
    await visible(page, text);
    cold.push(performance.now() - t0);
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(300);
    size.push(bytes());
    shift.push(await page.evaluate(() => new Promise((r) => { let s = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) s += e.value; }).observe({ type: 'layout-shift', buffered: true }); setTimeout(() => r(s), 50); })));
    t0 = performance.now();
    await page.goto(BC + path, { waitUntil: 'commit' });
    await visible(page, text);
    warm.push(performance.now() - t0);
    await ctx.close();
    if (path !== '/') {
      // Wechsel innerhalb der Anwendung: Klick in der Navigation des Bereichs
      const n = await newPage();
      await n.page.goto(BC + (FROM[path] ?? '/designvorlagen'));
      await n.page.waitForSelector('nav a', { timeout: 30_000 });
      await n.page.waitForTimeout(1500);
      const link = n.page.locator(`nav a[href="${path}"]`).first();
      if (await link.count().then((c) => c > 0) && (await link.isVisible())) {
        await link.hover();
        await n.page.waitForTimeout(150); // so lange liegt der Zeiger vor einem Klick typischerweise auf dem Link
        const t = performance.now();
        await link.click();
        await visible(n.page, text);
        inApp.push(performance.now() - t);
      }
      await n.ctx.close();
    }
  }
  results.push({ seite: path, 'erster Besuch ms': Math.round(median(cold)), 'erneut ms': Math.round(median(warm)), 'Klick ms': inApp.length ? Math.round(median(inApp)) : null, KB: Math.round(median(size)), Verschiebung: +median(shift).toFixed(3) });
  console.log(JSON.stringify(results.at(-1)));
}
await browser.close();
console.table(results);
if (process.env.PERF_OUT) fs.writeFileSync(process.env.PERF_OUT, JSON.stringify({ at: new Date().toISOString(), net: NET, rtt: RTT, cpu: CPU, results }, null, 2));
