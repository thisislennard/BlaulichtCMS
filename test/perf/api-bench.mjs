/**
 * Leistungstest der API: misst jede Listen- und Detailansicht einzeln und danach eine gemischte Last wie von vielen
 * gleichzeitig arbeitenden Personen. Ablauf und Voraussetzungen: test/perf/README.md.
 *
 *   BLAULICHTCMS_URL=http://localhost:7310 PERF_COOKIE='bc_session=…' node test/perf/api-bench.mjs
 *
 * Umgebung: PERF_RUNS (Messungen je Adresse, 12), PERF_USERS (gleichzeitige Personen, 25), PERF_SECONDS (Lastdauer, 20),
 * PERF_ONLY (RegExp auf Adressen, ohne Last), PERF_OUT (Ergebnis als JSON), PERF_LIMIT_MS (Exit-Code 1, wenn der Median einer Adresse darüber liegt).
 */
import fs from 'node:fs';
import http from 'node:http';

const BASE = new URL(process.env.BLAULICHTCMS_URL ?? 'http://localhost:7310');
const RUNS = Number(process.env.PERF_RUNS ?? 12);
const USERS = Number(process.env.PERF_USERS ?? 25);
const SECONDS = Number(process.env.PERF_SECONDS ?? 20);
const LIMIT = Number(process.env.PERF_LIMIT_MS ?? 0);
const ONLY = process.env.PERF_ONLY ? new RegExp(process.env.PERF_ONLY) : null;
const cookie = process.env.PERF_COOKIE;
if (!cookie) throw new Error('PERF_COOKIE setzen (Sitzungs-Cookie einer angemeldeten Person)');
const agent = new http.Agent({ keepAlive: true, maxSockets: 200 });

function get(path) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = http.get(new URL(`/api/v1${path}`, BASE), { agent, headers: { cookie, accept: 'application/json', 'accept-encoding': 'gzip' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, ms: performance.now() - t0, bytes: buf.length, buf, gzip: res.headers['content-encoding'] === 'gzip' });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}
async function json(path) {
  const { gunzipSync } = await import('node:zlib');
  const r = await get(path);
  if (r.status !== 200) throw new Error(`${path}: ${r.status}`);
  return JSON.parse(r.gzip ? gunzipSync(r.buf) : r.buf);
}
const pct = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];

// Kennungen für die Detailansichten aus den Listen
const first = (x) => (Array.isArray(x) ? x : Object.values(x).find((v) => Array.isArray(v) && v[0]?.id))?.[0]?.id;
const ids = {};
for (const [k, p] of Object.entries({ post: '/posts', coll: '/collections', press: '/press/requests?filter=all', warn: '/warnings', auto: '/automations', inc: '/incidents', conn: '/connections' })) ids[k] = first(await json(p).catch(() => []));
const now = Date.now();
const day = (n) => encodeURIComponent(new Date(now + n * 86_400_000).toISOString());

const PATHS = [
  '/auth/me', '/dashboard', '/dashboard/layout', '/approvals/pending', '/notifications', '/system/status', '/setup/checklist',
  '/posts', '/posts?q=Unfall', ids.post && `/posts/${ids.post}`, '/templates', '/insights?days=30', '/insights/pages', '/social-feed',
  '/collections', ids.coll && `/collections/${ids.coll}`, '/media/search', '/media/search?q=IMG_59', '/media-tags', '/trash', '/media-admin/storage', '/media-admin/jobs',
  '/incidents', ids.inc && `/incidents/${ids.inc}`, '/banners', '/warnings', ids.warn && `/warnings/${ids.warn}`, '/warning-config', '/warning-keywords', '/official-warnings', '/fe2-events',
  '/connections', ids.conn && `/connections/${ids.conn}`, '/sites', '/rss/feeds', '/rss/items', '/press/requests', ids.press && `/press/requests/${ids.press}`, '/press/contacts', '/press/releases',
  `/calendar/entries?from=${day(-7)}&to=${day(35)}`, '/calendar/categories', '/automations', ids.auto && `/automations/${ids.auto}`, ids.auto && `/automations/${ids.auto}/runs`, '/automation-approvals',
  '/users', '/roles', '/settings', '/audit', '/audit?q=Beitrag', '/system/logs', '/system/logs?q=Meldung', '/system/retention', '/search?q=Unfall', '/search?q=IMG_5', '/design-templates', '/updates',
].filter(Boolean).filter((p) => !ONLY || ONLY.test(p));

const results = [];
for (const p of PATHS) {
  const warm = await get(p);
  const t = [];
  for (let i = 0; i < RUNS; i++) t.push((await get(p)).ms);
  results.push({ path: p.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id').replace(/\d{4}-\d\d-\d\d[^&]*/g, '…'), status: warm.status, median: +pct(t, 0.5).toFixed(1), p95: +pct(t, 0.95).toFixed(1), kb: +(warm.bytes / 1024).toFixed(1) });
}
results.sort((a, b) => b.median - a.median);
console.table(results);

let load = null;
if (!ONLY) {
  // Gemischte Last: so oft fragen offene Ansichten nach (Kopfzeile, Dashboard, Listen)
  const mix = ['/notifications', '/notifications', '/approvals/pending', '/approvals/pending', '/dashboard', '/dashboard', '/system/status', '/posts', '/collections', '/auth/me', '/incidents', '/media/search', ids.post && `/posts/${ids.post}`, ids.coll && `/collections/${ids.coll}`].filter(Boolean);
  const lat = [];
  const byPath = {};
  let errors = 0;
  const end = Date.now() + SECONDS * 1000;
  await Promise.all(Array.from({ length: USERS }, async (_, u) => {
    for (let i = u; Date.now() < end; i++) {
      const p = mix[i % mix.length];
      const r = await get(p).catch(() => ({ status: 0, ms: 0 }));
      if (r.status !== 200) errors++;
      else {
        lat.push(r.ms);
        (byPath[p.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')] ??= []).push(r.ms);
      }
    }
  }));
  load = { users: USERS, seconds: SECONDS, requests: lat.length, perSecond: +(lat.length / SECONDS).toFixed(1), errors, median: +pct(lat, 0.5).toFixed(1), p95: +pct(lat, 0.95).toFixed(1), p99: +pct(lat, 0.99).toFixed(1) };
  console.log('Gemischte Last:', load);
  console.table(Object.entries(byPath).map(([path, a]) => ({ path, n: a.length, median: +pct(a, 0.5).toFixed(1), p95: +pct(a, 0.95).toFixed(1) })));
}
if (process.env.PERF_OUT) fs.writeFileSync(process.env.PERF_OUT, JSON.stringify({ at: new Date().toISOString(), results, load }, null, 2));
agent.destroy();
const bad = results.filter((r) => r.status >= 500 || (LIMIT && r.median > LIMIT));
if (bad.length || load?.errors) {
  console.log(`Auffällig: ${bad.map((b) => `${b.path} (${b.status}, ${b.median} ms)`).join(', ') || `${load.errors} Fehler unter Last`}`);
  process.exitCode = 1;
}
