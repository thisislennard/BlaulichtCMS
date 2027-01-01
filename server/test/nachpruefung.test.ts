import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { missingFile } from '../src/connections/common.js';
import { altParam } from '../src/connections/meta.js';
import { cleanupPagePosts, storePagePosts } from '../src/connections/page-sync.js';
import { publishX } from '../src/connections/x.js';
import { migrate } from '../src/db/migrate.js';
import { one, pool } from '../src/db/pool.js';
import { runRetention } from '../src/lib/retention.js';
import { setSettings } from '../src/lib/settings.js';
import { mediaPaths } from '../src/media/storage.js';
import { deliverPressReply } from '../src/routes/press-replies.js';
import { classifySmtpError, recordSent } from '../src/warnings/mail.js';

/** Funde der Nachprüfung Januar 2027 (#296–#304) gegen eine echte PostgreSQL-Datenbank. */

let app: FastifyInstance;
let cookie = '';
let siteId = '';
let colId = '';
const PASSWORD = 'Langes-Passwort-2026';
const bridgePrefix = crypto.randomBytes(6).toString('hex');
const bridgeKey = `bcb_${bridgePrefix}_${crypto.randomBytes(24).toString('base64url')}`;

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: method as any,
    url: `/api/v1${url}`,
    payload: body !== undefined ? JSON.stringify(body) : undefined,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(method !== 'GET' ? { 'x-blaulichtcms-request': '1' } : {}), ...(cookie ? { cookie } : {}), ...headers },
  });
  const set = res.headers['set-cookie'];
  if (set) cookie = (Array.isArray(set) ? set : [set]).map((c) => c.split(';')[0]).join('; ');
  let json: any = null;
  try {
    json = res.json();
  } catch {
    json = res.body;
  }
  return { status: res.statusCode, json };
}
const get = (u: string) => call('GET', u);
const post = (u: string, b: unknown = {}) => call('POST', u, b);

const addImage = async (collection = colId) => {
  const m = (await one<{ id: string }>(
    `INSERT INTO media (collection_id, original_name, size_bytes, sha256, status, kind, has_preview, has_public, processed_at)
     VALUES ($1, 'bild.jpg', 10, md5(random()::text) || md5(random()::text), 'ready', 'image', true, true, now()) RETURNING id`,
    [collection],
  ))!;
  const f = mediaPaths.publicFile(m.id, 'jpg');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, 'x');
  return m.id;
};
const addEntry = async (title: string, mediaIds: string[] = []) => {
  const r = await post('/incidents', { alarmAt: '2026-11-14T23:30:00.000Z', keyword: 'F 2', title, location: 'Nord', vehicles: 'HLF', units: '', siteId, mediaIds });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json as { id: string; content_hash: string };
};
const addCollection = async (title: string) => {
  const r = await post('/collections', { title, createLink: false });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.collection.id as string;
};

beforeAll(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  fs.rmSync(process.env.BLAULICHTCMS_DATA_DIR!, { recursive: true, force: true });
  await migrate(() => {});
  app = await buildApp();
  const { ensureSetupToken } = await import('../src/routes/auth.js');
  await ensureSetupToken();
  const token = fs.readFileSync(path.join(process.env.BLAULICHTCMS_DATA_DIR!, 'setup-token.txt'), 'utf8').trim();
  expect((await post('/auth/setup', { token, name: 'Alex Admin', email: 'admin@example.org', password: PASSWORD, organization: 'Musterorganisation', publicUrl: 'https://blaulichtcms.example.org/', timezone: 'Europe/Berlin' })).status).toBe(200);
  await setSettings({ 'security.require_2fa_admins': false, 'security.require_2fa_media': false, 'editorial.four_eyes': false });
  expect((await post('/auth/login', { email: 'admin@example.org', password: PASSWORD })).json.next).toBe('done');
  siteId = (await post('/sites', { name: 'Feuerwehr-Website' })).json.site.id;
  await pool.query(`UPDATE wp_sites SET status = 'active', key_prefix = $2, key_hash = $3, pairing_code_hash = NULL, site_url = 'https://wehr.example.org', paired_at = now() WHERE id = $1`, [siteId, bridgePrefix, crypto.createHash('sha256').update(bridgeKey).digest('hex')]);
  colId = await addCollection('Einsatzfotos');
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

describe('Einsatzliste: Freigabe und Bilder (#296, #297, #304)', () => {
  it('freigegebene Fassung lässt sich weder erneut einreichen noch zurückweisen', async () => {
    const e = await addEntry('Kaminbrand');
    expect((await post(`/incidents/${e.id}/submit`)).status).toBe(200);
    expect((await post(`/incidents/${e.id}/approve`, { contentHash: e.content_hash })).status).toBe(200);
    const again = await post(`/incidents/${e.id}/submit`);
    expect(again.status).toBe(409);
    expect(again.json.message).toMatch(/bereits freigegeben/);
    expect((await post(`/incidents/${e.id}/reject`, { note: 'Doch nicht.' })).status).toBe(409);
    await pool.query(`UPDATE incident_entries SET submitted_at = NULL WHERE id = $1`, [e.id]);
    expect((await post('/incidents/bulk/submit', { ids: [e.id] })).json).toEqual({ done: 0, skipped: 1 });
    expect((await get(`/incidents/${e.id}`)).json.state).toBe('approved');
  });

  it('Migration: zurückgewiesen und trotzdem freigegeben → Freigabe entfällt', async () => {
    const e = await addEntry('Altbestand');
    await pool.query(`UPDATE incident_entries SET approved_hash = content_hash, approved_at = now(), rejected_note = 'Ort falsch' WHERE id = $1`, [e.id]);
    await pool.query(fs.readFileSync(new URL('../migrations/241_incident_rejected_approval.sql', import.meta.url), 'utf8'));
    expect((await get(`/incidents/${e.id}`)).json.state).toBe('draft');
  });

  it('Löschfrist, Papierkorb und Sammlung lassen Bilder der Einsatzliste stehen – bis zum Zurückziehen', async () => {
    const col = await addCollection('Alte Sammlung');
    const [used, free] = [await addImage(col), await addImage(col)];
    const e = await addEntry('Wohnungsbrand', [used]);
    const trash = await call('DELETE', `/media/${used}`, {});
    expect(trash.status).toBe(400);
    expect(trash.json.message).toMatch(/Einsatzliste bei „Wohnungsbrand“/);
    const whole = await call('DELETE', `/collections/${col}`, {});
    expect(whole.status).toBe(409);
    expect(whole.json.message).toBe('1 Datei wird noch verwendet: „Einsatzliste: Wohnungsbrand“. Bitte die Dateien dort entfernen oder den Beitrag archivieren (bei veröffentlichten Beiträgen vorher zurückziehen) und dann erneut löschen.');
    const age = async () => {
      await pool.query(`UPDATE collections SET created_at = now() - interval '900 days', archived_at = now() - interval '900 days' WHERE id = $1`, [col]);
      await pool.query(`UPDATE media SET created_at = now() - interval '900 days', processed_at = now() - interval '900 days' WHERE collection_id = $1`, [col]);
    };
    await age();
    await runRetention({ dryRun: false });
    expect(await one('SELECT 1 FROM media WHERE id = $1', [used])).not.toBeNull();
    expect(await one('SELECT 1 FROM media WHERE id = $1', [free])).toBeNull();
    await pool.query(`UPDATE incident_entries SET withdrawn_at = now() WHERE id = $1`, [e.id]);
    await age();
    await runRetention({ dryRun: false });
    expect(await one('SELECT 1 FROM media WHERE id = $1', [used])).toBeNull();
  });

  it('Bildbereiche eines freigegebenen Eintrags sind gesperrt', async () => {
    const img = await addImage();
    const e = await addEntry('Verkehrsunfall', [img]);
    await post(`/incidents/${e.id}/submit`);
    expect((await post(`/incidents/${e.id}/approve`, { contentHash: e.content_hash })).status).toBe(200);
    const r = await call('PATCH', `/media/${img}/privacy`, { redactions: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }] });
    expect(r.status, JSON.stringify(r.json)).toBe(409);
    expect(r.json.message).toMatch(/freigegebenen Eintrag „Verkehrsunfall“/);
  });
});

describe('Seitenabgleich (#298, #300)', () => {
  const addConnection = async (deleted = false) =>
    (await one<any>(`INSERT INTO connections (name, kind, status, deleted_at) VALUES ('Seite', 'facebook', 'active', CASE WHEN $1 THEN now() END) RETURNING *`, [deleted]))!;
  const addPublication = async (connectionId: string, remoteId: string, marker: string, at: string) => {
    const p = (await post('/posts', { kind: 'news', title: `Beitrag ${remoteId}` })).json;
    const postId = p.id ?? p.post?.id;
    const rev = (await one<any>('SELECT id, content_hash FROM post_revisions WHERE post_id = $1', [postId]))!;
    const ap = (await one<any>(`INSERT INTO approvals (post_id, revision_id, content_hash, decision) VALUES ($3, $1, $2, 'approved') RETURNING id`, [rev.id, rev.content_hash, postId]))!;
    return (await one<any>(
      `INSERT INTO social_publications (post_id, revision_id, approval_id, connection_id, marker, status, remote_id, published_at) VALUES ($1,$2,$3,$4,$5,'published',$6,$7) RETURNING id`,
      [postId, rev.id, ap.id, connectionId, marker, remoteId, at],
    ))!.id as string;
  };
  const counts = (id: string) =>
    one<any>(`SELECT (SELECT count(*)::int FROM social_page_posts WHERE connection_id = $1) AS posts, (SELECT count(*)::int FROM social_page_stats WHERE connection_id = $1) AS stats, (SELECT count(*)::int FROM social_page_sync WHERE connection_id = $1) AS sync`, [id]);
  const fill = async (id: string) => {
    await pool.query(`INSERT INTO social_page_posts (connection_id, kind, remote_id, posted_at) VALUES ($1, 'facebook', 'alt', now())`, [id]);
    await pool.query(`INSERT INTO social_page_stats (connection_id, day) VALUES ($1, current_date)`, [id]);
    await pool.query(`INSERT INTO social_page_sync (connection_id) VALUES ($1)`, [id]);
  };

  it('gleiche Kennung geht vor gleichem Text; Löschen der Verbindung entfernt die Inhalte', async () => {
    const c = await addConnection();
    const { markerFor } = await import('../src/connections/channels.js');
    const text = 'Übung am Samstag';
    const first = await addPublication(c.id, 'r-1', markerFor(text, 'facebook'), '2026-12-01T10:00:00Z');
    await addPublication(c.id, 'r-2', markerFor(text, 'facebook'), '2026-12-08T10:00:00Z');
    await storePagePosts(c, [{ remoteId: 'r-1', postedAt: new Date('2026-12-01T10:00:00Z'), message: text, permalink: null, mediaType: null, imageUrl: null } as any], new Date('2026-11-01T00:00:00Z'), false);
    expect((await one<any>(`SELECT publication_id FROM social_page_posts WHERE remote_id = 'r-1'`))!.publication_id).toBe(first);

    await fill(c.id);
    const r = await call('DELETE', `/connections/${c.id}`, {});
    expect(r.json.mode, JSON.stringify(r.json)).toBe('hidden');
    expect(await counts(c.id)).toEqual({ posts: 0, stats: 0, sync: 0 });
  });

  it('Aufräumlauf entfernt Inhalte bereits gelöschter Verbindungen, aktive bleiben', async () => {
    const [gone, live] = [await addConnection(true), await addConnection()];
    await fill(gone.id);
    await fill(live.id);
    await cleanupPagePosts();
    expect(await counts(gone.id)).toEqual({ posts: 0, stats: 0, sync: 0 });
    expect(await counts(live.id)).toEqual({ posts: 1, stats: 1, sync: 1 });
  });
});

describe('Soziale Netzwerke: Bilder und Kürzen (#300)', () => {
  it('fehlende Bilddatei: Fehler vor dem Absenden statt Beitrag ohne Bild', async () => {
    const err = await publishX({ account: {} } as any, {}, { sp: { link: null }, rev: { title: 'T', body: 'x', social_texts: {} }, media: [{ id: crypto.randomUUID(), kind: 'image', has_public: true, original_name: 'bild.jpg' }] }).then(() => null, (e) => e);
    expect(err).toMatchObject({ errorClass: 'invalid_payload', message: missingFile({ original_name: 'bild.jpg' }).message });
  });

  it('Alternativtext wird nicht mitten im Emoji gekürzt', () => {
    const alt = altParam({ kind: 'image', alt: `${'a'.repeat(999)}🚒 und mehr` })!;
    expect(alt.length).toBeLessThanOrEqual(1000);
    expect(alt.isWellFormed()).toBe(true);
  });
});

describe('Mailversand: Speichern scheitert nach dem Senden (#299)', () => {
  it('gilt als „unbekannt“, nicht als „fehlgeschlagen“', async () => {
    const dbError = Object.assign(new Error('terminating connection'), { code: '57P01' });
    expect(classifySmtpError(dbError)).toBe('failed');
    const e = await recordSent(() => Promise.reject(dbError)).then(() => null, (x) => x);
    expect(classifySmtpError(e)).toBe('unknown');
    const down = await recordSent(() => Promise.reject(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }))).then(() => null, (x) => x);
    expect(classifySmtpError(down)).toBe('unknown');
    expect(await recordSent(async () => 1)).toBe(1);
  });

  it('Antwort auf eine Presseanfrage: kein erneuter Versand möglich', async () => {
    const { SMTPServer } = await import('smtp-server');
    let received = 0;
    const smtp = new SMTPServer({ authOptional: true, disabledCommands: ['STARTTLS', 'AUTH'], onData: (s, _x, cb) => (s.resume(), s.on('end', () => (received++, cb()))) });
    await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', () => r()));
    try {
      await setSettings({ 'smtp.host': '127.0.0.1', 'smtp.port': (smtp.server.address() as any).port, 'smtp.security': 'none', 'smtp.user': '', 'smtp.from': 'presse@example.org' } as any);
      const rq = (await one<any>(`INSERT INTO press_requests (case_no, status, channel, contact_name, contact_email, topic, body) VALUES ('P-2027-9001','new','mailbox','R','r@example.org','T','B') RETURNING id`))!;
      const m = (await one<any>(`INSERT INTO press_messages (request_id, direction, status, message_id, refs, from_address, to_addresses, cc_addresses, subject, text_body) VALUES ($1,'out','queued','<a@b>','{}','presse@example.org','{r@example.org}','{}','Re','Text') RETURNING id`, [rq.id]))!;
      await pool.query(`CREATE FUNCTION fail_sent() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status = 'sent' THEN RAISE EXCEPTION 'voll' USING ERRCODE = '53100'; END IF; RETURN NEW; END $$`);
      await pool.query(`CREATE TRIGGER fail_sent BEFORE UPDATE ON press_messages FOR EACH ROW EXECUTE FUNCTION fail_sent()`);
      await deliverPressReply(m.id);
      await pool.query(`DROP TRIGGER fail_sent ON press_messages`);
      expect(received).toBe(1);
      expect((await one<any>('SELECT status FROM press_messages WHERE id = $1', [m.id]))!.status).toBe('unknown');
      expect((await post(`/press/replies/${m.id}/retry`)).status).toBe(409);
    } finally {
      await new Promise<void>((r) => smtp.close(() => r()));
    }
  });
});

describe('Sammlung im Papierkorb (#301)', () => {
  it('keine neuen Links, Uploads oder Änderungen; „Fotos sammeln“ legt eine neue Sammlung an', async () => {
    const p = (await post('/posts', { kind: 'news', title: 'Mit Fotos' })).json;
    const postId = p.id ?? p.post?.id;
    const first = await post(`/posts/${postId}/collect`);
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    const col = first.json.collectionId;
    expect((await call('DELETE', `/collections/${col}`, {})).status).toBe(200);
    const link = await post(`/collections/${col}/links`);
    expect(link.status).toBe(400);
    expect(link.json.message).toMatch(/Papierkorb/);
    const upload = await post(`/collections/${col}/upload-sessions`, { clientKey: 'a'.repeat(32), name: 'a.jpg', size: 10 });
    expect(upload.status).toBe(400);
    expect(upload.json.message).toMatch(/Papierkorb/);
    expect((await call('PATCH', `/collections/${col}`, { title: 'Neuer Titel' })).status).toBe(404);
    const second = await post(`/posts/${postId}/collect`);
    expect(second.json.reused).toBeUndefined();
    expect(second.json.collectionId).not.toBe(col);
  });
});

describe('Website-Schnittstelle: Bilder zurückgezogener Beiträge (#302)', () => {
  it('liefert sie nach dem Zurückziehen nicht mehr aus, nach erneutem Veröffentlichen wieder', async () => {
    const img = await addImage();
    const p = (await post('/posts', { kind: 'news', title: 'Mit Bild' })).json;
    const postId = p.id ?? p.post?.id;
    const rev = (await one<any>(`UPDATE post_revisions SET media_ids = ARRAY[$2::uuid] WHERE post_id = $1 RETURNING id, content_hash`, [postId, img]))!;
    const ap = (await one<any>(`INSERT INTO approvals (post_id, revision_id, content_hash, decision) VALUES ($3, $1, $2, 'approved') RETURNING id`, [rev.id, rev.content_hash, postId]))!;
    const add = (action: string, status: string, min: number) =>
      pool.query(`INSERT INTO publications (post_id, revision_id, approval_id, site_id, action, status, created_at) VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(mins => $7))`, [postId, rev.id, ap.id, siteId, action, status, min]);
    const fetchImage = async () => (await app.inject({ url: `/api/v1/bridge/media/${img}`, headers: { authorization: `Bearer ${bridgeKey}`, 'x-blaulichtcms-bridge-version': '0.9.0' } })).statusCode;
    await add('publish', 'published', -30);
    expect(await fetchImage()).toBe(200);
    await add('unpublish', 'queued', -20);
    expect(await fetchImage()).toBe(200);
    await pool.query(`UPDATE publications SET status = 'published' WHERE post_id = $1 AND action = 'unpublish'`, [postId]);
    expect(await fetchImage()).toBe(404);
    await pool.query(`UPDATE publications SET status = 'canceled' WHERE post_id = $1 AND action = 'publish'`, [postId]);
    await add('publish', 'queued', -10);
    expect(await fetchImage()).toBe(200);
  });
});

describe('Eingaben und Suche (#303)', () => {
  it('Nullzeichen: 400 statt interner Fehler', async () => {
    const r = await post('/posts', { kind: 'news', title: 'Titel\u0000mit Nullzeichen' });
    expect(r.status).toBe(400);
    expect(r.json.message).toMatch(/ungültige Zeichen/);
  });

  it('Datum eines Einsatzes in der eingestellten Zeitzone', async () => {
    await addEntry('Zeitzonenprobe');
    const hit = async () => JSON.stringify((await get('/search?q=Zeitzonenprobe')).json);
    expect(await hit()).toContain('15.11.2026');
    await setSettings({ 'general.timezone': 'UTC' } as any);
    expect(await hit()).toContain('14.11.2026');
    await setSettings({ 'general.timezone': 'Europe/Berlin' } as any);
  });
});
