import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import { many, one, pool } from '../db/pool.js';
import { requireAuth } from '../auth/context.js';
import { audit } from '../lib/audit.js';
import { AppError, badRequest, notFound } from '../lib/errors.js';
import { httpRequest } from '../lib/http.js';
import { getSettings } from '../lib/settings.js';
import { log } from '../lib/log.js';
import { stripControlChars } from '../lib/text.js';
import { stripTags } from '../lib/markup.js';
import { revisionHash } from './posts.js';
import { emitRssItem } from '../automations/events.js';
import { noUrlCredentials, URL_CREDENTIALS_MSG } from '../lib/urls.js';

/**
 * RSS- und Atom-Quellen. Abruf nur über den geschützten HTTP-Client (keine internen Adressen,
 * Größen- und Zeitlimit, Redirects geprüft). Private Ziele nur nach ausdrücklicher Freigabe
 * (Einstellung „security.allowed_private_hosts“).
 */
export interface FeedItem {
  key: string;
  title: string;
  link: string | null;
  summary: string;
  published: Date | null;
}
export interface ParsedFeed {
  title: string;
  siteUrl: string | null;
  items: FeedItem[];
}

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', textNodeName: '#text', processEntities: true, htmlEntities: true, isArray: (name) => ['item', 'entry', 'link'].includes(name) });

/** Textwert aus dem XML; Steuerzeichen (u. a. NUL, das PostgreSQL ablehnt) entfallen (#249). */
const text = (v: any): string => {
  if (v == null) return '';
  if (typeof v === 'string' || typeof v === 'number') return stripControlChars(String(v));
  if (typeof v === 'object' && '#text' in v) return stripControlChars(String(v['#text']));
  return '';
};
const stripHtml = (s: string) => stripTags(s, ' ').replace(/\s+/g, ' ').trim();
const date = (s: string) => {
  const d = s ? new Date(s) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

export function parseFeed(xml: string): ParsedFeed {
  let doc: any;
  try {
    doc = parser.parse(xml);
  } catch {
    throw badRequest('Die Adresse liefert keinen lesbaren RSS- oder Atom-Feed.');
  }
  if (doc?.rss?.channel || doc?.['rdf:RDF']) {
    const ch = doc.rss?.channel ?? doc['rdf:RDF'].channel;
    const rawItems = doc.rss?.channel?.item ?? doc['rdf:RDF']?.item ?? [];
    return {
      title: stripHtml(text(ch?.title)) || 'Unbenannter Feed',
      siteUrl: text(Array.isArray(ch?.link) ? ch.link.find((l: any) => typeof l === 'string') ?? ch.link[0] : ch?.link) || null,
      items: rawItems.slice(0, 200).map((it: any) => {
        const link = text(Array.isArray(it.link) ? it.link[0] : it.link) || null;
        const guid = text(it.guid) || link || text(it.title);
        return { key: crypto.createHash('sha256').update(guid).digest('hex'), title: stripHtml(text(it.title)) || '(ohne Titel)', link, summary: stripHtml(text(it.description) || text(it['content:encoded'])).slice(0, 600), published: date(text(it.pubDate) || text(it['dc:date'])) };
      }),
    };
  }
  if (doc?.feed) {
    const f = doc.feed;
    const linkOf = (links: any[]) => {
      const l = (links ?? []).find((x: any) => !x['@rel'] || x['@rel'] === 'alternate') ?? (links ?? [])[0];
      return l ? l['@href'] ?? text(l) : null;
    };
    return {
      title: stripHtml(text(f.title)) || 'Unbenannter Feed',
      siteUrl: linkOf(f.link),
      items: (f.entry ?? []).slice(0, 200).map((e: any) => {
        const link = linkOf(e.link);
        const id = text(e.id) || link || text(e.title);
        return { key: crypto.createHash('sha256').update(id).digest('hex'), title: stripHtml(text(e.title)) || '(ohne Titel)', link, summary: stripHtml(text(e.summary) || text(e.content)).slice(0, 600), published: date(text(e.published) || text(e.updated)) };
      }),
    };
  }
  throw badRequest('Die Adresse liefert keinen RSS- oder Atom-Feed.');
}

async function fetchFeed(url: string, cache: { etag?: string | null; lastModified?: string | null } = {}) {
  const s = await getSettings();
  const headers: Record<string, string> = { accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8', 'user-agent': 'BlaulichtCMS-Feedreader/1.0' };
  if (cache.etag) headers['if-none-match'] = cache.etag;
  if (cache.lastModified) headers['if-modified-since'] = cache.lastModified;
  let res;
  try {
    res = await httpRequest({ method: 'GET', url, headers, timeoutMs: 15_000, maxResponseBytes: 3 * 1024 * 1024, maxRedirects: 3, allowPrivateHosts: (s as any)['security.allowed_private_hosts'] ?? [] });
  } catch (e: any) {
    if (e instanceof AppError) throw e;
    const msg = String(e?.message ?? e);
    // Allgemeine Meldung ohne aufgelöste IP (#148); Einzelheiten stehen im Systemprotokoll
    if (/intern|privat|gesperrt/i.test(msg)) throw new AppError(400, 'feed_blocked', 'Die Adresse zeigt auf ein internes Netz und ist gesperrt. Interne Adressen gibt die Plattform-Administration unter Einstellungen → Sicherheit frei.');
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(msg)) throw new AppError(502, 'feed_dns', 'Die Adresse ist nicht auffindbar (Name unbekannt). Bitte die Schreibweise prüfen.');
    if (/timeout|timed out|ETIMEDOUT/i.test(msg)) throw new AppError(504, 'feed_timeout', 'Die Quelle antwortet nicht rechtzeitig.');
    throw new AppError(502, 'feed_unreachable', 'Die Quelle ist nicht erreichbar.');
  }
  if (res.status === 304) return { notModified: true as const };
  if (res.status >= 400) throw new AppError(502, 'feed_http', `Die Quelle antwortet mit HTTP ${res.status}.`);
  return { notModified: false as const, feed: parseFeed(res.text()), etag: res.headers['etag'] ?? null, lastModified: res.headers['last-modified'] ?? null };
}

/**
 * Einträge speichern. `emit`: neue Einträge an Automationen melden (nur beim regulären Abruf, nicht beim ersten Einlesen
 * einer Quelle). Jeder Eintrag für sich: Lässt sich einer nicht speichern, wird er übersprungen und gemeldet – die
 * übrigen kommen trotzdem an, und der nächste Abruf bleibt nicht an derselben Stelle hängen (#249).
 */
async function storeItems(feedId: string, items: FeedItem[], emit = false): Promise<{ added: number; skipped: string[] }> {
  let added = 0;
  const skipped: string[] = [];
  for (const it of items) {
    let inserted = false;
    try {
      const r = await pool.query(
        `INSERT INTO rss_items (feed_id, dedup_key, title, link, summary, published_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (feed_id, dedup_key) DO NOTHING`,
        [feedId, it.key, it.title.slice(0, 300), it.link && /^https?:\/\//i.test(it.link) ? it.link.slice(0, 1000) : null, it.summary, it.published],
      );
      inserted = !!r.rowCount;
    } catch (e) {
      skipped.push(it.title.slice(0, 80));
      log('warn', 'rss', `Feed ${feedId}: Eintrag übersprungen – ${(e as Error).message}`);
      continue;
    }
    if (inserted) {
      added++;
      if (emit) await emitRssItem(feedId, it);
    }
  }
  return { added, skipped };
}

/** Hinweis zur Quelle, wenn Einträge übersprungen wurden (Liste der Quellen); null = alles übernommen. */
export function skippedNote(skipped: string[]): string | null {
  if (!skipped.length) return null;
  const names = skipped.slice(0, 3).map((t) => `„${t}“`).join(', ');
  const head = skipped.length === 1 ? '1 Eintrag konnte nicht übernommen werden und wurde' : `${skipped.length} Einträge konnten nicht übernommen werden und wurden`;
  return `${head} übersprungen: ${names}${skipped.length > 3 ? ' …' : ''}. Details im Systemprotokoll.`.slice(0, 500);
}

/** Fälliger Abruf aller aktiven Quellen (vom Worker aufgerufen). */
export async function refreshDueFeeds() {
  const feeds = await many<any>(`SELECT * FROM rss_feeds WHERE active AND (last_fetch_at IS NULL OR last_fetch_at < now() - make_interval(mins => interval_min)) ORDER BY last_fetch_at NULLS FIRST LIMIT 20`);
  for (const f of feeds) await refreshFeed(f).catch(() => {});
}

export async function refreshFeed(f: any) {
  await pool.query('UPDATE rss_feeds SET last_fetch_at = now() WHERE id = $1', [f.id]);
  try {
    const r = await fetchFeed(f.url, { etag: f.etag, lastModified: f.last_modified });
    if (!r.notModified) {
      const s = await storeItems(f.id, r.feed.items, true);
      await pool.query('UPDATE rss_feeds SET etag = $2, last_modified = $3, last_warning = $4 WHERE id = $1', [f.id, r.etag, r.lastModified, skippedNote(s.skipped)]);
    }
    await pool.query('UPDATE rss_feeds SET last_success_at = now(), last_error = NULL WHERE id = $1', [f.id]);
  } catch (e) {
    await pool.query('UPDATE rss_feeds SET last_error = $2 WHERE id = $1', [f.id, (e as Error).message.slice(0, 300)]);
    log('warn', 'rss', `Feed ${f.title}: ${(e as Error).message}`);
    throw e;
  }
}

/**
 * Quelle nur mit erfolgreichem Probeabruf übernehmen (Hinzufügen und geänderte Adresse): Der Server lädt und liest den
 * Feed wie bei der Vorschau. Jeder Fehler – nicht erreichbar, intern gesperrt, kein RSS/Atom – ergibt 400 mit Grund,
 * damit nie eine Quelle eingetragen wird, die nie funktioniert hat.
 */
export async function probeFeed(url: string) {
  try {
    const r = await fetchFeed(url);
    if (r.notModified) throw badRequest('Die Quelle hat keine Daten geliefert.');
    return r;
  } catch (e) {
    if (e instanceof AppError) throw new AppError(400, e.code, `Quelle nicht übernommen: ${e.message}`);
    throw new AppError(400, 'feed_failed', `Quelle nicht übernommen: ${(e as Error).message}`);
  }
}

export async function rssRoutes(app: FastifyInstance) {
  app.post('/rss/preview', { preHandler: requireAuth('source.manage'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const { url } = z.object({ url: z.url().max(1000).refine(noUrlCredentials, URL_CREDENTIALS_MSG) }).parse(req.body);
    const r = await fetchFeed(url);
    if (r.notModified) throw badRequest('Keine Daten.');
    return { title: r.feed.title, siteUrl: r.feed.siteUrl, count: r.feed.items.length, items: r.feed.items.slice(0, 5).map((i) => ({ title: i.title, link: i.link, published: i.published, summary: i.summary.slice(0, 200) })) };
  });

  app.get('/rss/feeds', { preHandler: requireAuth('source.view') }, async () =>
    many<any>(`SELECT f.*, (SELECT count(*)::int FROM rss_items i WHERE i.feed_id = f.id) AS item_count FROM rss_feeds f ORDER BY f.title`),
  );

  app.post('/rss/feeds', { preHandler: requireAuth('source.manage'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const b = z.object({ url: z.url().max(1000).refine(noUrlCredentials, URL_CREDENTIALS_MSG), title: z.string().trim().max(200).optional(), intervalMin: z.number().int().min(5).max(1440).default(30) }).parse(req.body);
    if (await one('SELECT 1 FROM rss_feeds WHERE url = $1', [b.url])) throw new AppError(409, 'feed_exists', 'Diese Quelle ist bereits eingetragen.');
    const r = await probeFeed(b.url);
    const f = await one<any>(
      `INSERT INTO rss_feeds (url, title, site_url, interval_min, etag, last_modified, last_fetch_at, last_success_at, created_by) VALUES ($1,$2,$3,$4,$5,$6, now(), now(), $7) RETURNING *`,
      [b.url, b.title || r.feed.title, r.feed.siteUrl, b.intervalMin, r.etag, r.lastModified, req.auth!.user?.id ?? null],
    );
    const s = await storeItems(f.id, r.feed.items);
    const added = s.added;
    if (s.skipped.length) f.last_warning = (await one<any>('UPDATE rss_feeds SET last_warning = $2 WHERE id = $1 RETURNING last_warning', [f.id, skippedNote(s.skipped)]))!.last_warning;
    await audit(req.auth!.actor, 'rss.feed_added', { type: 'rss_feed', id: f.id, label: f.title }, { url: b.url, eintraege: added });
    return { feed: f, added };
  });

  /** Name, Adresse und Abrufintervall ändern. Eine neue Adresse gilt erst nach erfolgreichem Probeabruf. */
  app.put('/rss/feeds/:id', { preHandler: requireAuth('source.manage'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const b = z.object({ url: z.url().max(1000).refine(noUrlCredentials, URL_CREDENTIALS_MSG), title: z.string().trim().min(1).max(200), intervalMin: z.number().int().min(5).max(1440) }).parse(req.body);
    const f = await one<any>('SELECT * FROM rss_feeds WHERE id = $1', [id]);
    if (!f) throw notFound();
    const urlChanged = b.url !== f.url;
    if (urlChanged && (await one('SELECT 1 FROM rss_feeds WHERE url = $1 AND id <> $2', [b.url, id]))) throw new AppError(409, 'feed_exists', 'Diese Quelle ist bereits eingetragen.');
    let added = 0;
    if (urlChanged) {
      const r = await probeFeed(b.url);
      await pool.query(
        `UPDATE rss_feeds SET url = $2, site_url = $3, etag = $4, last_modified = $5, last_fetch_at = now(), last_success_at = now(), last_error = NULL WHERE id = $1`,
        [id, b.url, r.feed.siteUrl, r.etag, r.lastModified],
      );
      const s = await storeItems(id, r.feed.items);
      added = s.added;
      await pool.query('UPDATE rss_feeds SET last_warning = $2 WHERE id = $1', [id, skippedNote(s.skipped)]);
    }
    const row = await one<any>('UPDATE rss_feeds SET title = $2, interval_min = $3 WHERE id = $1 RETURNING *', [id, b.title, b.intervalMin]);
    await audit(req.auth!.actor, 'rss.feed_updated', { type: 'rss_feed', id, label: b.title }, { url: urlChanged ? { vorher: f.url, nachher: b.url } : undefined, intervall: b.intervalMin !== f.interval_min ? b.intervalMin : undefined, eintraege: urlChanged ? added : undefined });
    return { feed: row, added };
  });

  app.post('/rss/feeds/:id/refresh', { preHandler: requireAuth('source.manage'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const f = await one<any>('SELECT * FROM rss_feeds WHERE id = $1', [id]);
    if (!f) throw notFound();
    await refreshFeed(f);
    return { ok: true };
  });

  app.delete('/rss/feeds/:id', { preHandler: requireAuth('source.manage') }, async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const f = await one<any>('DELETE FROM rss_feeds WHERE id = $1 RETURNING title', [id]);
    if (!f) throw notFound();
    await audit(req.auth!.actor, 'rss.feed_removed', { type: 'rss_feed', id, label: f.title });
    return { ok: true };
  });

  app.get('/rss/items', { preHandler: requireAuth('source.view') }, async (req) => {
    const q = z.object({ filter: z.enum(['new', 'starred', 'hidden', 'all']).default('new'), feedId: z.uuid().optional(), limit: z.coerce.number().min(1).max(200).default(50) }).parse(req.query);
    const where = q.filter === 'new' ? 'i.hidden_at IS NULL' : q.filter === 'starred' ? 'i.starred_at IS NOT NULL AND i.hidden_at IS NULL' : q.filter === 'hidden' ? 'i.hidden_at IS NOT NULL' : 'true';
    return many<any>(
      `SELECT i.*, f.title AS feed_title FROM rss_items i JOIN rss_feeds f ON f.id = i.feed_id
        WHERE ${where} AND ($1::uuid IS NULL OR i.feed_id = $1)
        ORDER BY COALESCE(i.published_at, i.fetched_at) DESC LIMIT $2`,
      [q.feedId ?? null, q.limit],
    );
  });

  app.post('/rss/items/:id', { preHandler: requireAuth('source.items') }, async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { action } = z.object({ action: z.enum(['star', 'unstar', 'hide', 'unhide']) }).parse(req.body);
    const uid = req.auth!.user?.id ?? null;
    const sql = {
      star: 'starred_at = now(), starred_by = $2',
      unstar: 'starred_at = NULL, starred_by = NULL',
      hide: 'hidden_at = now(), hidden_by = $2',
      unhide: 'hidden_at = NULL, hidden_by = NULL',
    }[action];
    const r = await one<any>(`UPDATE rss_items SET ${sql} WHERE id = $1 RETURNING id`, action.startsWith('un') ? [id] : [id, uid]);
    if (!r) throw notFound();
    return { ok: true };
  });

  /** Eintrag als Themenidee übernehmen: Beitragsentwurf mit Original-Link. */
  app.post('/rss/items/:id/idea', { preHandler: requireAuth('source.items') }, async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const it = await one<any>(`SELECT i.*, f.title AS feed_title FROM rss_items i JOIN rss_feeds f ON f.id = i.feed_id WHERE i.id = $1`, [id]);
    if (!it) throw notFound();
    if (it.idea_post_id) return { postId: it.idea_post_id, duplicate: true };
    const userId = req.auth!.user?.id ?? null;
    const body = `${it.summary ? it.summary + '\n\n' : ''}Quelle: ${it.feed_title}${it.link ? ` – ${it.link}` : ''}`;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const p = await one<any>(`INSERT INTO posts (kind, title, created_by, updated_by) VALUES ('news', $1, $2, $2) RETURNING id`, [it.title.slice(0, 200), userId], client);
      const rev = { title: it.title.slice(0, 200), body, excerpt: '', media_ids: [] as string[], cover_id: null, site_id: null };
      await client.query(
        `INSERT INTO post_revisions (post_id, number, title, body, excerpt, media_ids, cover_id, site_id, content_hash, created_by, change_note) VALUES ($1,1,$2,$3,'','{}',NULL,NULL,$4,$5,'Themenidee aus RSS')`,
        [p.id, rev.title, body, revisionHash(rev), userId],
      );
      await client.query('UPDATE rss_items SET idea_post_id = $2, starred_at = COALESCE(starred_at, now()) WHERE id = $1', [id, p.id]);
      await client.query('COMMIT');
      await audit(req.auth!.actor, 'rss.idea_created', { type: 'post', id: p.id, label: it.title }, { quelle: it.feed_title });
      return { postId: p.id, duplicate: false };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });
}
