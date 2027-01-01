-- #297: Löschfrist und Papierkorb prüfen je Datei, ob ein Eintrag der Einsatzliste sie verwendet.
CREATE INDEX IF NOT EXISTS incident_entries_media_idx ON incident_entries USING gin (media_ids);
