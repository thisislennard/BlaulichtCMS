-- #296: Zurückgewiesene Einträge der Einsatzliste, deren Fassung wegen einer früheren Freigabe weiter als freigegeben galt.
-- Freigeben leert rejected_note und lässt submitted_at stehen – die Kombination unten entsteht nur durch diesen Fehler.
UPDATE incident_entries SET approved_hash = NULL, approved_by = NULL, approved_at = NULL
 WHERE rejected_note IS NOT NULL AND submitted_at IS NULL AND approved_hash = content_hash;
