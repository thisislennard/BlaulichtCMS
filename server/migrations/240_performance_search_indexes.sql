-- Leistung: Beitragssuche, Banner, Dashboard, Benachrichtigungen, Medien- und Quellenliste (Messwerte: test/perf/README.md).
-- Rein additiv. Die neue Spalte schreibt post_revisions einmal neu (Sekunden bei einigen tausend Fassungen).

-- Suchtext einer Fassung, vereinheitlicht wie foldText()/foldSql() in server/src/routes/search.ts (Umlaute, Groß-/Klein-
-- schreibung). Die Suche berechnete ihn bisher bei jeder Anfrage für jeden Beitrag. PostgreSQL hält die Spalte selbst
-- aktuell; server/test/search.test.ts prüft, dass sie zu foldSql() passt.
ALTER TABLE post_revisions ADD COLUMN IF NOT EXISTS search_text text GENERATED ALWAYS AS (
  replace(replace(replace(replace(
    translate(lower(coalesce(title || ' ' || body || ' ' || excerpt, '')), 'àáâãåèéêëìíîïòóôõùúûçäöüß', 'aaaaaeeeeiiiioooouuucaous'),
    'ae', 'a'), 'oe', 'o'), 'ue', 'u'), 'ss', 's')
) STORED;

-- Letzter Auftrag je Banner (Bannerliste, Dashboard): bisher wurden je Banner alle Aufträge gelesen
CREATE INDEX IF NOT EXISTS banner_jobs_banner_idx ON banner_jobs (banner_id, created_at DESC);
-- Benachrichtigungen (Kopfzeile jeder offenen Ansicht): Sortierung aus dem Index
CREATE INDEX IF NOT EXISTS notifications_recent_idx ON notifications ((COALESCE(updated_at, created_at)) DESC, id DESC);
-- Neueste Veröffentlichungen im Dashboard
CREATE INDEX IF NOT EXISTS publications_created_idx ON publications (created_at DESC);
-- Neueste Meldungen aus Quellen (sortiert nach Veröffentlichung, ersatzweise Abruf)
CREATE INDEX IF NOT EXISTS rss_items_latest_idx ON rss_items ((COALESCE(published_at, fetched_at)) DESC) WHERE hidden_at IS NULL;
-- Medieneingang im Dashboard und Dateiliste über alle Sammlungen (neueste zuerst); offene Sichtung als Zähler
CREATE INDEX IF NOT EXISTS media_recent_idx ON media (created_at DESC, id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_unreviewed_idx ON media (collection_id) WHERE deleted_at IS NULL AND status = 'ready' AND selection = 'pending';
