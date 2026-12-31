/**
 * Stabilitätstest: Während mehrere Personen arbeiten (Anfragen und Live-Verbindungen), fällt etwas aus – z. B. die
 * Datenbank startet neu. Gemessen wird, ob der Server durchhält und wie schnell alles wieder antwortet.
 * Ablauf und Voraussetzungen: test/perf/README.md. Nur gegen eine Testinstanz verwenden.
 *
 *   PERF_COOKIE='bc_session=…' node test/perf/restart-check.mjs "<Befehl, der den Ausfall auslöst>"
 *
 * Umgebung: BLAULICHTCMS_URL, PERF_USERS (10), PERF_STREAMS (20), PERF_SECONDS (Messung nach dem Ausfall, 40).
 */
import { execFile } from 'node:child_process';

const BC = process.env.BLAULICHTCMS_URL ?? 'http://localhost:7310';
const USERS = Number(process.env.PERF_USERS ?? 10);
const STREAMS = Number(process.env.PERF_STREAMS ?? 20);
const SECONDS = Number(process.env.PERF_SECONDS ?? 40);
const command = process.argv[2];
if (!command || !process.env.PERF_COOKIE) throw new Error('Aufruf: PERF_COOKIE=… node test/perf/restart-check.mjs "<Befehl>"');
const headers = { cookie: process.env.PERF_COOKIE };
const PATHS = ['/auth/me', '/dashboard', '/posts?limit=50', '/notifications', '/approvals/pending', '/incidents'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const start = Date.now();
const t = () => (Date.now() - start) / 1000;
const samples = []; // [Sekunde, ok, Status, ms]
let running = true;
async function user(i) {
  for (let n = i; running; n++) {
    const t0 = Date.now();
    const status = await fetch(`${BC}/api/v1${PATHS[n % PATHS.length]}`, { headers, signal: AbortSignal.timeout(30_000) }).then(async (r) => (await r.arrayBuffer(), r.status), (e) => e.cause?.code ?? e.name);
    samples.push([t(), status === 200, status, Date.now() - t0]);
    await sleep(status === 200 ? 100 : 500);
  }
}
let live = 0;
async function stream() {
  while (running) {
    try {
      const r = await fetch(`${BC}/api/v1/events`, { headers });
      if (r.status === 200) {
        live++;
        try {
          for await (const _ of r.body) if (!running) break;
        } finally {
          live--;
        }
      } else await r.arrayBuffer();
    } catch {
      /* neu verbinden */
    }
    await sleep(1500 + Math.random() * 1500);
  }
}
for (let i = 0; i < USERS; i++) user(i);
for (let i = 0; i < STREAMS; i++) stream();

await sleep(5000);
console.log(`vor dem Ausfall: ${samples.length} Anfragen, ${samples.filter((s) => !s[1]).length} Fehler, ${live}/${STREAMS} Live-Verbindungen`);
const at = t();
await new Promise((resolve) => execFile('/bin/sh', ['-c', command], (e, out, err) => (e && console.log('Befehl:', e.message, err), resolve())));
await sleep(SECONDS * 1000);
const after = samples.filter((s) => s[0] >= at);
const bad = after.filter((s) => !s[1]);
const lastBad = bad.length ? bad.at(-1)[0] - at : 0;
const kinds = {};
for (const s of bad) kinds[s[2]] = (kinds[s[2]] ?? 0) + 1;
console.log(`nach dem Ausfall: ${after.length} Anfragen, ${bad.length} Fehler ${JSON.stringify(kinds)}, letzter Fehler nach ${lastBad.toFixed(1)} s, längste Antwort ${Math.max(...after.map((s) => s[3]))} ms, ${live}/${STREAMS} Live-Verbindungen`);
running = false;
const ok = live === STREAMS && lastBad < SECONDS / 2 && after.at(-1)?.[1];
console.log(ok ? 'erholt' : 'NICHT erholt');
process.exit(ok ? 0 : 1);
