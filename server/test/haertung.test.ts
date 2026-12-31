import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { redactPath } from '../src/app.js';
import { expand, parseRrule, seriesEnd, type SeriesSource } from '../src/calendar/recurrence.js';
import { mastodonHtmlToText } from '../src/connections/mastodon.js';
import { httpRequest, isPrivateAddress } from '../src/lib/http.js';
import { cleanupTileCache } from '../src/lib/map-tiles.js';
import { removeBetween, removeElements, stripTags } from '../src/lib/markup.js';
import { cleanupBackupTemp } from '../src/ops/backup.js';
import { decodeEntities, decodeQuotedPrintable, htmlToText, parseAddressList, parseMail, parseParams, sanitizeHtml } from '../src/press/mime.js';
import { parseFeed } from '../src/routes/rss.js';
import { sanitizeSvg } from '../src/templates/files.js';

/** Funde aus dem Sicherheitsaudit (#280–#287), ohne Datenbank. */

/** Laufzeit in ms. Die Grenzen unten sind großzügig; quadratischer Aufwand läge bei diesen Längen bei Minuten. */
function took(fn: () => unknown): number {
  const t = performance.now();
  fn();
  return performance.now() - t;
}

describe('Fremdtext: Aufwand wächst nur mit der Länge (#280)', () => {
  const N = 1_000_000;
  const rep = (s: string) => s.repeat(Math.ceil(N / s.length));

  it('HTML in Text umwandeln und bereinigen', () => {
    for (const piece of ['<', '<!--', '<script>', '<script ', '<a href="https://x', '<a href=https://x>', '<li ', '</p', '<p x="', ' \n', '&#', 'a=']) {
      const html = rep(piece);
      expect(took(() => htmlToText(html)), `htmlToText ${piece}`).toBeLessThan(5_000);
      expect(took(() => sanitizeHtml(html)), `sanitizeHtml ${piece}`).toBeLessThan(5_000);
      expect(took(() => mastodonHtmlToText(html)), `mastodon ${piece}`).toBeLessThan(5_000);
    }
  });

  it('Kopfzeilen, Adresslisten und Übertragungskodierung', () => {
    for (const piece of ['a', '=?', '(', '<', '<a@', '@', 'a@', '" ', '=?x?Q?']) {
      const v = rep(piece);
      expect(took(() => parseAddressList(v)), `Adressliste ${piece}`).toBeLessThan(5_000);
      expect(took(() => parseMail(Buffer.from(`Date: ${v}\r\nSubject: ${v}\r\nFrom: ${v}\r\n\r\nx`, 'latin1'))), `Mail ${piece}`).toBeLessThan(10_000);
    }
    expect(took(() => decodeQuotedPrintable(rep(' ')))).toBeLessThan(5_000);
    expect(took(() => parseFeed(`<rss><channel><title><![CDATA[${rep('<')}]]></title></channel></rss>`))).toBeLessThan(5_000);
  });

  it('Ergebnis bei üblichen Inhalten', () => {
    expect(stripTags('a <b>b</b> c < d')).toBe('a b c < d');
    expect(removeBetween('a<!--x-->b<!--y', '<!--', '-->')).toBe('ab<!--y');
    expect(removeElements('a<STYLE>x</style >b<style>y', ['style'])).toBe('ab<style>y');
    expect(removeElements('<styled>a</styled><style>b</style>c', ['style'])).toBe('<styled>a</styled>c');
    expect(htmlToText('<a href="https://x.de/a"><b>Hier</b></a> und <a href="https://x.de">https://x.de</a> – 3 < 5 &nbsp; <a>ohne</a>')).toBe('Hier (https://x.de/a) und https://x.de – 3 < 5 ohne');
    expect(mastodonHtmlToText('<p>Eins<br>Zwei</p><p>Drei &amp; <a href="#">vier</a></p>')).toBe('Eins\nZwei\n\nDrei & vier');
    expect(decodeQuotedPrintable('a  \r\nb =\r\nc=C3=A4 d').toString('utf8')).toBe('a\r\nb cä d');
    expect(parseAddressList('Team: a@x.de, "B, C" <b@x.de>; d@x.de (Dora); <kaputt>, e@x.de')).toEqual([
      { name: '', address: 'a@x.de' },
      { name: 'B, C', address: 'b@x.de' },
      { name: 'Dora', address: 'd@x.de' },
      { name: '', address: 'e@x.de' },
    ]);
  });

  it('Bereinigen: Stil- und Skriptinhalt entfällt, Reste ergeben kein neues Tag, Formularinhalt bleibt', () => {
    expect(sanitizeHtml('<style>p{color:red}</style><p>Text</p>').html).toBe('<p>Text</p>');
    expect(sanitizeHtml('<form action="https://x"><p>Mail</p><input></form>').html).toBe('<p>Mail</p>');
    for (const h of ['<<script>script>alert(1)<</script>/script>', '<scr<script></script>ipt>alert(1)</script>', '<<iframe>iframe src=x>', '<img src=x onerror=alert(1)', '<svg/onload=alert(1)>', '<p title=a<script>x']) {
      const out = sanitizeHtml(h).html;
      expect(out, h).not.toMatch(/<\s*\/?(script|iframe|svg)/i);
      expect(out, h).not.toMatch(/<[^>]*\son/i);
    }
  });

  it('Namen aus der Mail verändern keine Objekte, Fortsetzungen sind begrenzt', () => {
    parseParams('attachment; __proto__*0=x; __proto__=y; constructor=z');
    expect(({} as any)[0]).toBeUndefined();
    expect(took(() => parseParams('attachment; filename*4000000000=x; filename*0=a'))).toBeLessThan(1_000);
    expect(parseParams('attachment; filename*4000000000=x; filename*0=a; filename*1=b').params.filename).toBe('ab');
    expect(decodeEntities('&constructor; &amp;')).toBe('&constructor; &');
  });

  it('SVG: nur eine XML-Deklaration', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
    expect(sanitizeSvg(`<?xml version="1.0"?>${svg}`)).toContain('<rect');
    expect(() => sanitizeSvg(`<?xml version="1.0"?><?xml-stylesheet href="x"?>${svg}`)).toThrow(/Verarbeitungsanweisungen/);
    expect(() => sanitizeSvg(`<?xml-stylesheet href="x"?>${svg}`)).toThrow(/Verarbeitungsanweisungen/);
  });
});

describe('Kalender: Regeln ohne Treffer enden früh (#281)', () => {
  const src = (rule: string, start = Date.UTC(2026, 0, 5, 9)): SeriesSource => ({ start, end: start + 3600_000, allDay: false, tz: 'Europe/Berlin', rrule: parseRrule(rule, 'Europe/Berlin') });
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

  it('leere Regeln', () => {
    for (const r of ['FREQ=YEARLY;BYDAY=MO;BYSETPOS=300;COUNT=5', 'FREQ=YEARLY;INTERVAL=7;BYMONTH=2;BYMONTHDAY=30;COUNT=5', 'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30;COUNT=5', 'FREQ=DAILY;INTERVAL=7;BYDAY=TU;COUNT=5', 'FREQ=MONTHLY;BYDAY=MO;BYSETPOS=9;COUNT=5']) {
      const s = src(r);
      expect(took(() => expect(seriesEnd(s)).toBe(s.end)), r).toBeLessThan(1_000);
      expect(expand(s, Date.UTC(2200, 0, 1), Date.UTC(2201, 0, 1)), r).toEqual([]);
    }
  });

  it('seltene Regeln bleiben vollständig', () => {
    // 29. Februar an einem Montag: 2044, 2072, 2112 (2100 ist kein Schaltjahr)
    const days = expand(src('FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29;BYDAY=MO;COUNT=4'), Date.UTC(2027, 0, 1), Date.UTC(2150, 0, 1)).map((o) => iso(o.start));
    expect(days).toEqual(['2044-02-29', '2072-02-29', '2112-02-29']);
    // nur jedes 100. Jahr ab 2100: der 29. Februar kommt erst im Schaltjahr 2400 wieder
    const rare = src('FREQ=YEARLY;INTERVAL=100;BYMONTH=2;BYMONTHDAY=29;COUNT=3', Date.UTC(2000, 1, 29, 9));
    expect(iso(seriesEnd(rare)!)).toBe('2800-02-29');
    expect(expand(src('FREQ=WEEKLY'), Date.UTC(2026, 5, 1), Date.UTC(2026, 5, 15)).map((o) => iso(o.start))).toEqual(['2026-06-01', '2026-06-08']);
  });
});

describe('Ausgehende Abrufe (#282)', () => {
  it('nur gewöhnliche öffentliche Adressen gelten als öffentlich', () => {
    for (const ip of ['::a00:1', '::7f00:1', 'fec0::1', '100::1', '5f00::1', '64:ff9b::a00:1', '2002:a00:1::1', '2001:db8::1', 'ff02::1', '4000::1', '192.0.2.1', '198.18.0.1', '224.0.0.1', '255.255.255.255']) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['9.9.9.9', '193.99.144.80', '2a00:1450:4001:80b::200e', '2620:fe::fe']) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('307 auf einen anderen Host: Inhalt wird nicht weitergereicht, ohne Inhalt wird gefolgt', async () => {
    const seen: string[] = [];
    const listen = (h: http.RequestListener) => new Promise<http.Server>((r) => { const s = http.createServer(h); s.listen(0, '127.0.0.1', () => r(s)); });
    const port = (s: http.Server) => (s.address() as any).port;
    const target = await listen((req, res) => (seen.push(req.method!), res.end('ziel')));
    const source = await listen((_req, res) => res.writeHead(307, { location: `http://127.0.0.1:${port(target)}/` }).end());
    try {
      const url = `http://127.0.0.1:${port(source)}/`;
      const o = { url, allowPrivateHosts: ['127.0.0.1'], timeoutMs: 5_000 };
      await expect(httpRequest({ ...o, method: 'POST', body: 'geheim' })).rejects.toThrow(/anderen Host/);
      expect(seen).toEqual([]);
      expect((await httpRequest({ ...o, method: 'GET' })).text()).toBe('ziel');
    } finally {
      target.close();
      source.close();
    }
  });
});

describe('Aufräumen und Schwärzen (#283, #285, #286)', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bc-haertung-'));
  const put = (file: string, ageMs: number, size = 1) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(size));
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(file, t, t);
  };

  it('entfernt nur alte Zwischendateien der Sicherung', () => {
    const dir = tmp();
    try {
      const b = 'blaulichtcms-2026-01-01-02-00-00-abcdef.bcbk';
      const gone = [`${b}.pruefung`, `${b}.pruefung.part`, `${b}.klartext`, `${b}.neu`, `${b}.part`, '.probe-x.dump', '.ziel-lesen-ab.tmp'];
      for (const f of [...gone, b, 'notiz.txt']) put(path.join(dir, f), 5 * 3600_000);
      put(path.join(dir, `neu-${b}`), 5 * 3600_000);
      put(path.join(dir, `${b}2.bcbk.pruefung`), 60_000);
      expect(cleanupBackupTemp(3 * 3600_000, dir)).toBe(gone.length);
      expect(fs.readdirSync(dir).sort()).toEqual([b, `${b}2.bcbk.pruefung`, `neu-${b}`, 'notiz.txt'].sort());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('begrenzt den Kachelspeicher und behält die neuesten Kacheln', async () => {
    const dir = tmp();
    try {
      for (let i = 0; i < 10; i++) put(path.join(dir, '5', '1', `${i}.png`), (10 - i) * 60_000, 100);
      put(path.join(dir, '5', '1', '3.png.ab.tmp'), 2 * 3600_000);
      expect(await cleanupTileCache(1_000, dir)).toBe(1);
      expect(await cleanupTileCache(800, dir)).toBe(4);
      expect(fs.readdirSync(path.join(dir, '5', '1')).sort()).toEqual(['4.png', '5.png', '6.png', '7.png', '8.png', '9.png']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('schwärzt Schlüssel in allen öffentlichen Adressen', () => {
    for (const p of ['/api/v1/public/social/', '/api/v1/public/calendar/', '/api/v1/public/press/unsubscribe/', '/api/v1/public/upload/', '/u/', '/einladung/', '/presse-abmelden/']) expect(redactPath(`${p}geheim?x=1`)).toBe(`${p}***`);
    expect(redactPath('/api/v1/public/social/geheim/images/a.webp')).toBe('/api/v1/public/social/***/images/a.webp');
  });
});
