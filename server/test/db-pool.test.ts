import { afterAll, describe, expect, it } from 'vitest';
import { pool, one, tx } from '../src/db/pool.js';

/** Datenbankverbindung reißt mitten in einer Transaktion ab (Neustart der Datenbank, Zeitgrenze für untätige Transaktionen). */
describe('Datenbankverbindungen', () => {
  afterAll(() => pool.end());

  it('Abriss einer ausgeliehenen Verbindung: nur diese Anfrage scheitert, der Prozess läuft weiter', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      await expect(
        tx(async (client) => {
          const { pid } = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0];
          await pool.query('SELECT pg_terminate_backend($1)', [pid]);
          await new Promise((r) => setTimeout(r, 300)); // Verbindung untätig: Der Fehler kommt als Ereignis, nicht als Antwort
          await client.query('SELECT 1');
        }),
      ).rejects.toThrow();
      expect(uncaught).toEqual([]);
      expect((await one('SELECT 1 AS ok'))!.ok).toBe(1);
      expect(pool.totalCount).toBe(1); // die abgerissene Verbindung ist verworfen
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });
});
