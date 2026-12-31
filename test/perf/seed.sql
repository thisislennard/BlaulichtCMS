-- Fiktive Massendaten für die Leistungstests (test/perf/README.md). NUR in eine Wegwerf-Datenbank einspielen, deren
-- Ersteinrichtung abgeschlossen ist. Größenordnung: mehrere Jahre Betrieb einer größeren Organisation.
-- Menge anpassen: psql -v f=0.2 -f test/perf/seed.sql (Faktor, Standard 1)
\if :{?f} \else \set f 1 \endif
\set ON_ERROR_STOP on
BEGIN;
SELECT setseed(0.42);
CREATE TEMP TABLE me AS SELECT id FROM users ORDER BY created_at LIMIT 1;
-- Feste Kennungen je laufender Nummer: Verknüpfungen ohne teure Zufallsauswahl
CREATE FUNCTION pg_temp.u(k text, n bigint) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$ SELECT overlay(overlay(md5(k || ':' || n) placing '4' from 13) placing '8' from 17)::uuid $$;
CREATE FUNCTION pg_temp.n(x numeric, f numeric) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT greatest(1, (x * f)::int) $$;

INSERT INTO users (id, email, name, roles, status, created_at)
  SELECT pg_temp.u('user', g), 'person' || g || '@example.org', 'Person ' || g, '{editor}', 'active', now() - interval '700 days' FROM generate_series(1, 60) g;
INSERT INTO wp_sites (id, name, status, site_url, plugin_version, last_seen_at, paired_at)
  SELECT pg_temp.u('site', g), 'Website ' || g, 'active', 'https://www' || g || '.example.org', '0.10.0', now(), now() FROM generate_series(1, 4) g;

-- Beiträge mit Fassungen, Freigaben, Veröffentlichungen
INSERT INTO posts (id, kind, title, current_revision, archived_at, created_at, created_by, updated_at)
  SELECT pg_temp.u('post', g), (ARRAY['news','incident','event','situation'])[1 + g % 4], 'Beitrag ' || g || ' Verkehrsunfall Musterstadt', 1 + g % 5,
         CASE WHEN g % 10 = 0 THEN now() END, now() - g * interval '5 hours',
         CASE WHEN g % 20 = 0 THEN (SELECT id FROM me) ELSE pg_temp.u('user', 1 + g % 60) END, now() - g * interval '5 hours'
    FROM generate_series(1, pg_temp.n(5000, :f)) g;
INSERT INTO post_revisions (id, post_id, number, title, body, excerpt, media_ids, site_id, content_hash, submitted_at, submitted_by, created_at, created_by)
  SELECT pg_temp.u('rev' || k, g), pg_temp.u('post', g), k, 'Beitrag ' || g || ' Verkehrsunfall Musterstadt', repeat('Die Einsatzkräfte sicherten die Einsatzstelle und nahmen auslaufende Betriebsstoffe auf. ', 25), 'Kurzfassung zum Einsatz',
         ARRAY[pg_temp.u('media', g * 3), pg_temp.u('media', g * 3 + 1)], pg_temp.u('site', 1 + g % 4), md5('h' || g || k),
         CASE WHEN k < 1 + g % 5 OR g % 50 <> 3 THEN now() - g * interval '5 hours' END, pg_temp.u('user', 1 + g % 60), now() - g * interval '5 hours', pg_temp.u('user', 1 + g % 60)
    FROM generate_series(1, pg_temp.n(5000, :f)) g, LATERAL generate_series(1, 1 + g % 5) k;
INSERT INTO approvals (id, post_id, revision_id, content_hash, decision, decided_by, decided_at)
  SELECT pg_temp.u('appr', g), pg_temp.u('post', g), pg_temp.u('rev' || (1 + g % 5), g), md5('h' || g || (1 + g % 5)), CASE WHEN g % 40 = 5 THEN 'rejected' ELSE 'approved' END, (SELECT id FROM me), now() - g * interval '4 hours'
    FROM generate_series(1, pg_temp.n(5000, :f)) g WHERE g % 50 NOT IN (3, 7);
INSERT INTO publications (post_id, revision_id, approval_id, site_id, status, created_at, result_at, remote_url)
  SELECT pg_temp.u('post', g), pg_temp.u('rev' || (1 + g % 5), g), pg_temp.u('appr', g), pg_temp.u('site', 1 + g % 4), CASE WHEN g % 60 = 1 THEN 'failed' ELSE 'published' END, now() - g * interval '4 hours', now() - g * interval '4 hours', 'https://www1.example.org/' || g
    FROM generate_series(1, pg_temp.n(5000, :f)) g WHERE g % 50 NOT IN (3, 7) AND g % 40 <> 5 AND g % 30 <> 2;

-- Sammlungen und Medien (nur Datensätze, keine Dateien)
INSERT INTO collections (id, title, purpose, created_at, created_by, event_date)
  SELECT pg_temp.u('coll', g), 'Sammlung ' || g, 'Einsatzfotos', now() - g * interval '1 day', pg_temp.u('user', 1 + g % 60), current_date - g FROM generate_series(1, pg_temp.n(600, :f)) g;
INSERT INTO upload_links (id, collection_id, token_hash, label, expires_at, created_at)
  SELECT pg_temp.u('link', g), pg_temp.u('coll', g), md5('t' || g), 'Link ' || g, now() + interval '7 days' - g * interval '1 day', now() - g * interval '1 day' FROM generate_series(1, pg_temp.n(600, :f)) g;
INSERT INTO media (id, collection_id, upload_link_id, original_name, declared_type, mime, kind, size_bytes, sha256, width, height, status, has_preview, has_public, selection, sort_order, created_at, processed_at, taken_at)
  SELECT pg_temp.u('media', g), pg_temp.u('coll', c), pg_temp.u('link', c), 'IMG_' || g || '.jpg', 'image/jpeg', 'image/jpeg', 'image', 3000000 + g, md5('m' || g) || md5('n' || g), 4000, 3000,
         CASE WHEN g % 100 = 0 THEN 'rejected' ELSE 'ready' END, true, true, (ARRAY['pending','selected','skipped','selected','on_hold'])[1 + g % 5], g, now() - g * interval '15 minutes', now(), now() - g * interval '15 minutes'
    FROM (SELECT g, 1 + CASE WHEN g % 20 = 0 THEN 0 ELSE g % pg_temp.n(600, :f) END AS c FROM generate_series(1, pg_temp.n(60000, :f)) g) x;
INSERT INTO media_tags (id, name) SELECT pg_temp.u('tag', g), 'Schlagwort ' || g FROM generate_series(1, 80) g;
INSERT INTO media_tag_links (media_id, tag_id) SELECT pg_temp.u('media', g), pg_temp.u('tag', 1 + g % 80) FROM generate_series(1, pg_temp.n(60000, :f), 2) g;

-- Protokolle, Benachrichtigungen, Aufträge
INSERT INTO audit_events (at, actor_id, actor_name, actor_type, action, object_type, object_id, object_label)
  SELECT now() - (300000 - g) * interval '2 minutes', pg_temp.u('user', 1 + g % 60), 'Person ' || (1 + g % 60), 'user', (ARRAY['post.updated','media.selected','auth.login','post.approved'])[1 + g % 4], 'post', pg_temp.u('post', 1 + g % 5000)::text, 'Beitrag ' || g
    FROM generate_series(1, pg_temp.n(300000, :f)) g;
INSERT INTO app_logs (at, level, source, message)
  SELECT now() - (150000 - g) * interval '15 seconds', (ARRAY['info','info','info','warn','error'])[1 + g % 5], (ARRAY['api','worker','media','rss'])[1 + g % 4], 'Meldung ' || g FROM generate_series(1, pg_temp.n(150000, :f)) g;
INSERT INTO notifications (created_at, user_id, permission, kind, title, body, link, category, object_type, object_id)
  SELECT now() - (30000 - g) * interval '10 minutes', CASE WHEN g % 3 = 0 THEN (SELECT id FROM me) WHEN g % 3 = 1 THEN pg_temp.u('user', 1 + g % 60) END, CASE WHEN g % 3 = 2 THEN 'approval.post' END, 'info', 'Hinweis ' || g, 'Text', '/beitraege', 'approval', 'post', pg_temp.u('post', 1 + g % 5000)::text
    FROM generate_series(1, pg_temp.n(30000, :f)) g;
INSERT INTO notification_reads (notification_id, user_id) SELECT id, (SELECT id FROM me) FROM notifications WHERE id % 10 <> 0;
INSERT INTO jobs (kind, status, run_at, created_at, updated_at) SELECT 'perf.noop', 'done', now() - g * interval '1 minute', now() - g * interval '1 minute', now() - g * interval '1 minute' FROM generate_series(1, pg_temp.n(50000, :f)) g;

-- Einsatzliste, Banner
INSERT INTO incident_entries (id, site_id, content_hash, alarm_at, number, keyword, keyword_label, category, title, location, report, vehicles, units, submitted_at, approved_hash, approved_at, created_at)
  SELECT pg_temp.u('inc', g), pg_temp.u('site', 1), md5('i' || g), now() - g * interval '8 hours', 1 + g % 1000, 'THL ' || g % 4, 'Technische Hilfeleistung', 'Hilfeleistung', 'Einsatz ' || g, 'Musterstadt', repeat('Einsatzbericht. ', 40), 'HLF 20, DLK 23', 'Löschzug Mitte',
         now() - g * interval '7 hours', CASE WHEN g % 100 <> 1 THEN md5('i' || g) END, now() - g * interval '6 hours', now() - g * interval '8 hours' FROM generate_series(1, pg_temp.n(5000, :f)) g;
INSERT INTO incident_jobs (entry_id, site_id, action, revision, payload, status, created_at)
  SELECT pg_temp.u('inc', g), pg_temp.u('site', 1), 'upsert', 1, '{}', 'done', now() - g * interval '6 hours' FROM generate_series(1, pg_temp.n(5000, :f)) g, generate_series(1, 2) WHERE g % 100 <> 1;
INSERT INTO banners (id, site_id, title, text, starts_at, ends_at, content_hash, submitted_at, approved_hash, created_at, ended_at)
  SELECT pg_temp.u('ban', g), pg_temp.u('site', 1 + g % 4), 'Hinweis ' || g, 'Text', now() - g * interval '1 day', now() - g * interval '1 day' + interval '30 days', md5('b' || g), now() - g * interval '1 day', md5('b' || g), now() - g * interval '1 day', CASE WHEN g % 2 = 0 THEN now() END FROM generate_series(1, pg_temp.n(1500, :f)) g;
INSERT INTO banner_jobs (banner_id, site_id, action, revision, payload, status, created_at)
  SELECT pg_temp.u('ban', g), pg_temp.u('site', 1 + g % 4), 'upsert', k, jsonb_build_object('title', 'Hinweis ' || g, 'tone', 'info', 'priority', 1, 'starts_at', now() - g * interval '1 day', 'ends_at', now() - g * interval '1 day' + interval '30 days'), 'done', now() - g * interval '1 day' + k * interval '1 minute' FROM generate_series(1, pg_temp.n(1500, :f)) g, generate_series(1, 4) k;

-- Verbindungen, amtliche Warnungen, Warnentwürfe, FE2
INSERT INTO connections (id, kind, name, status) VALUES (pg_temp.u('conn', 1), 'warnfeed', 'Warnmeldungen', 'disabled'), (pg_temp.u('conn', 2), 'facebook', 'Seite', 'disabled'), (pg_temp.u('conn', 3), 'fe2', 'Alarmierung', 'disabled');
INSERT INTO official_warnings (connection_id, identifier, sender, sent_at, severity, event, headline, description, areas, expires_at, in_area, received_at, chain_root)
  SELECT pg_temp.u('conn', 1), 'warn-' || g, 'Wetterdienst', now() - g * interval '1 hour', 'Moderate', 'Sturm', 'Amtliche Warnung ' || g, repeat('Es treten Sturmböen auf. ', 20), '{Musterkreis}', now() - g * interval '1 hour' + interval '12 hours', g % 3 = 0, now() - g * interval '1 hour', 'warn-' || g FROM generate_series(1, pg_temp.n(8000, :f)) g;
INSERT INTO connection_receipts (connection_id, trigger, ok, duration_ms, received, created_at) SELECT pg_temp.u('conn', 1), 'scheduled', true, 100, 3, now() - g * interval '1 minute' FROM generate_series(1, pg_temp.n(20000, :f)) g;
INSERT INTO fe2_events (event_key, keyword, title, received_at, connection_id) SELECT 'e' || g, 'B2', 'Alarm ' || g, now() - g * interval '8 hours', pg_temp.u('conn', 3) FROM generate_series(1, pg_temp.n(3000, :f)) g;
INSERT INTO social_publications (id, post_id, revision_id, approval_id, connection_id, status, marker, created_at, updated_at, published_at, insights_stage)
  SELECT pg_temp.u('soc', g), pg_temp.u('post', g), pg_temp.u('rev' || (1 + g % 5), g), pg_temp.u('appr', g), pg_temp.u('conn', 2), 'published', 'm' || g, now() - g * interval '5 hours', now() - g * interval '5 hours', now() - g * interval '5 hours', 1 FROM generate_series(1, pg_temp.n(5000, :f)) g WHERE g % 50 NOT IN (3, 7);
INSERT INTO social_insights (publication_id, stage, fetched_at, metrics)
  SELECT pg_temp.u('soc', g), k, now() - g * interval '5 hours', jsonb_build_object('views', g, 'reactions', g % 50) FROM generate_series(1, pg_temp.n(5000, :f)) g, generate_series(1, 3) k WHERE g % 50 NOT IN (3, 7);
INSERT INTO warnings (id, case_no, kind, template_id, created_at, updated_at, created_by)
  SELECT pg_temp.u('warn', g), 'W-' || g, 'initial', (SELECT id FROM warning_templates LIMIT 1), now() - g * interval '10 hours', now() - g * interval '10 hours', pg_temp.u('user', 1) FROM generate_series(1, pg_temp.n(1000, :f)) g;
INSERT INTO warning_revisions (warning_id, number, data, content_hash, submitted_at)
  SELECT pg_temp.u('warn', g), 1, jsonb_build_object('headline', 'Warnung ' || g, 'description', repeat('Text ', 200)), md5('w' || g), CASE WHEN g % 3 = 0 THEN now() END FROM generate_series(1, pg_temp.n(1000, :f)) g;

-- RSS, Presse, Kalender
INSERT INTO rss_feeds (id, url, title, active) SELECT pg_temp.u('feed', g), 'https://feed' || g || '.example.org/', 'Quelle ' || g, false FROM generate_series(1, 15) g;
INSERT INTO rss_items (feed_id, dedup_key, title, link, summary, published_at, fetched_at) SELECT pg_temp.u('feed', 1 + g % 15), 'k' || g, 'Meldung ' || g, 'https://feed1.example.org/' || g, repeat('Zusammenfassung ', 15), now() - g * interval '20 minutes', now() - g * interval '20 minutes' FROM generate_series(1, pg_temp.n(30000, :f)) g;
INSERT INTO press_requests (id, case_no, status, outlet, contact_name, contact_email, topic, body, assignee_id, due_at, created_at, updated_at)
  SELECT pg_temp.u('press', g), 'P-' || g, CASE WHEN g <= 60 THEN 'new' ELSE 'done' END, 'Musterblatt', 'Kontakt ' || g, 'k' || g || '@example.org', 'Anfrage ' || g, 'Text', CASE WHEN g % 5 = 0 THEN (SELECT id FROM me) END, now() + (30 - g) * interval '1 day', now() - g * interval '9 hours', now() - g * interval '9 hours' FROM generate_series(1, pg_temp.n(3000, :f)) g;
INSERT INTO press_messages (request_id, direction, subject, text_body, html_body, received_at, created_at)
  SELECT pg_temp.u('press', g), CASE WHEN k % 2 = 1 THEN 'in' ELSE 'out' END, 'Anfrage ' || g, repeat('Mailtext ', 300), repeat('<p>Mailtext</p>', 300), now() - g * interval '9 hours', now() - g * interval '9 hours' FROM generate_series(1, pg_temp.n(3000, :f)) g, generate_series(1, 4) k;
INSERT INTO press_request_events (request_id, at, kind, text) SELECT pg_temp.u('press', g), now() - g * interval '9 hours', 'note', 'Notiz' FROM generate_series(1, pg_temp.n(3000, :f)) g, generate_series(1, 6);
INSERT INTO press_contacts (name, outlet, email) SELECT 'Kontakt ' || g, 'Redaktion ' || g, 'presse' || g || '@example.org' FROM generate_series(1, pg_temp.n(1500, :f)) g;
INSERT INTO calendar_events (title, starts_at, ends_at) SELECT 'Termin ' || g, now() + (g - 3000) * interval '6 hours', now() + (g - 3000) * interval '6 hours' + interval '2 hours' FROM generate_series(1, pg_temp.n(5000, :f)) g;
INSERT INTO calendar_events (title, starts_at, ends_at, rrule) SELECT 'Dienst ' || g, date_trunc('hour', now()) - interval '900 days' + g * interval '7 hours', date_trunc('hour', now()) - interval '900 days' + g * interval '7 hours' + interval '2 hours', (ARRAY['FREQ=WEEKLY','FREQ=MONTHLY','FREQ=DAILY;INTERVAL=3'])[1 + g % 3] FROM generate_series(1, pg_temp.n(150, :f)) g;

-- Workflows
INSERT INTO automations (id, name, status, graph_hash) SELECT pg_temp.u('auto', g), 'Workflow ' || g, 'disabled', 'x' FROM generate_series(1, 25) g;
INSERT INTO automation_runs (id, automation_id, mode, trigger, input_node, status, graph, graph_hash, created_at, started_at, finished_at)
  SELECT pg_temp.u('run', g), pg_temp.u('auto', 1 + g % 25), 'live', 'event', 'n1', CASE WHEN g % 30 = 0 THEN 'failed' ELSE 'succeeded' END, jsonb_build_object('nodes', jsonb_build_array(jsonb_build_object('id', 'n1', 'note', repeat('x', 1500)))), 'x', now() - g * interval '10 minutes', now() - g * interval '10 minutes', now() - g * interval '9 minutes' FROM generate_series(1, pg_temp.n(30000, :f)) g;
INSERT INTO automation_steps (run_id, node_id, node_type, status, started_at) SELECT pg_temp.u('run', g), 'n' || k, 'x', 'done', now() FROM generate_series(1, pg_temp.n(30000, :f)) g, generate_series(1, 4) k;
COMMIT;
ANALYZE;
