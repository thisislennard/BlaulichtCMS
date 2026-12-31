# Leistungs- und Stabilitätstests

Drei Skripte gegen eine laufende **Testinstanz** (Produktions-Build) mit fiktiven Massendaten. Nicht Teil der CI: Zeiten
hängen von der Maschine ab. Aussagekräftig ist nur der Vergleich zweier Stände auf demselben Rechner.

| Skript | misst |
|---|---|
| `api-bench.mjs` | jede Listen- und Detailansicht der API einzeln, danach gemischte Last (25 Personen, 20 s) |
| `page-bench.mjs` | neun Seiten im Browser bei 10 Mbit/s, 60 ms Laufzeit und viermal langsamerem Prozessor: erster Besuch, erneuter Aufruf, Klick in der Navigation, Datenmenge, Verschiebung des Layouts |
| `restart-check.mjs` | übersteht der Server einen Ausfall unter Last, und wann antwortet er wieder? |

## Ablauf

1. Wegwerf-Datenbank anlegen, `npm run build`, API und Worker starten, Ersteinrichtung abschließen
   (`docs/entwicklung.md`).
2. Daten einspielen: `psql "$DATABASE_URL" -f test/perf/seed.sql`, danach `ANALYZE`. Kleiner mit `-v f=0.2`. Standard:
   5 000 Beiträge, 60 000 Medien, 1 500 Banner, rund 1 100 Einsätze im laufenden Jahr.
3. Anmelden und das Sitzungs-Cookie übergeben:

```bash
export BLAULICHTCMS_URL=http://localhost:7310 PERF_COOKIE='bc_session=…'
node test/perf/api-bench.mjs
node test/perf/page-bench.mjs
node test/perf/restart-check.mjs "docker restart bc-testdb"
```

`PERF_ONLY='^/posts'` misst nur passende Adressen, `PERF_OUT=datei.json` speichert das Ergebnis, `PERF_LIMIT_MS=200`
beendet `api-bench.mjs` mit Fehler, wenn eine Adresse im Median langsamer ist. Weitere Schalter stehen in den Skripten.

> Nach einem neuen Build die API neu starten, sonst liefert sie noch die alte `index.html`.

Ergebnisse: [docs/technik.md](../../docs/technik.md#leistungsprüfung-31122026).
