import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';

/**
 * Live-Status: Server-Sent Events melden, welche Tabellen sich geändert haben. Betroffene Ansichten laden
 * danach den bestätigten Stand über die API. Nach einer Unterbrechung wird alles neu geladen.
 */
type LiveState = 'connecting' | 'live' | 'reconnecting' | 'off';
const Ctx = createContext<LiveState>('off');

/**
 * Leistung (#192): Änderungen gebündelt in Neuladen umsetzen – bei vielen Uploads meldet der Server mehrere Änderungen
 * pro Sekunde, und jede Person lud sonst Dashboard und Sammlungen jedes Mal neu. Die erste Änderung erscheint nach
 * einer Sekunde; reißt die Folge nicht ab, wächst der Abstand auf fünf Sekunden und fällt nach einer Pause zurück.
 * Wiederverbinden mit wachsendem, zufällig gestreutem Abstand: Nach einem Neustart kämen sonst alle Personen in
 * derselben Sekunde zurück und lüden alles gleichzeitig neu. Verborgene Tabs
 * schließen die Live-Verbindung nach einer Minute: Ohne HTTP/2 erlaubt der Browser nur 6 Verbindungen je Server, und
 * jeder offene Tab hielte eine davon dauerhaft – ab dem sechsten Tab hinge die Oberfläche. Beim Zurückkehren wird neu
 * verbunden und alles neu geladen.
 */
const INVALIDATE_DELAY_MS = 1000;
const INVALIDATE_MAX_MS = 5000;
/** So lange ohne Änderung, dann gilt wieder der kurze Abstand */
const INVALIDATE_QUIET_MS = 10_000;
const RETRY_MIN_MS = 3000;
const RETRY_MAX_MS = 30_000;
const HIDDEN_CLOSE_MS = 60_000;

const MAP: Record<string, string[][]> = {
  // ['approvals-pending']: Freigaben über alle Arten (#251) – Kopfzeile und Seite Freigaben
  posts: [['posts'], ['post'], ['dashboard'], ['approvals-pending']],
  post_revisions: [['posts'], ['post'], ['dashboard'], ['approvals-pending']],
  approvals: [['posts'], ['post'], ['dashboard'], ['approvals-pending']],
  publications: [['posts'], ['post'], ['dashboard'], ['sites'], ['approvals-pending']],
  media: [['collection'], ['collections'], ['dashboard']],
  collections: [['collection'], ['collections'], ['dashboard']],
  banners: [['banners'], ['dashboard'], ['approvals-pending']],
  banner_jobs: [['banners'], ['dashboard'], ['approvals-pending']],
  incident_entries: [['incidents'], ['dashboard'], ['approvals-pending']],
  incident_jobs: [['incidents'], ['dashboard'], ['approvals-pending']],
  wp_sites: [['sites'], ['dashboard'], ['setup-checklist']],
  notifications: [['notifications']],
  press_messages: [['approvals-pending'], ['dashboard']],
  automation_approvals: [['approvals-pending'], ['dashboard'], ['automation-approvals']],
  rss_items: [['rss'], ['dashboard']],
  warnings: [['warnings'], ['warning'], ['dashboard'], ['approvals-pending']],
  warning_revisions: [['warnings'], ['warning'], ['dashboard'], ['approvals-pending']],
  warning_approvals: [['warnings'], ['warning'], ['dashboard'], ['approvals-pending']],
  warning_sends: [['warnings'], ['warning'], ['dashboard'], ['approvals-pending']],
  social_publications: [['post'], ['posts']],
  connections: [['connections'], ['connection'], ['social-targets']],
  official_warnings: [['official-warnings'], ['dashboard']],
  fe2_events: [['fe2-events'], ['posts']],
  // Rollen geändert: eigene Rechte, Navigation und Rollenliste sofort neu laden
  roles: [['me'], ['roles'], ['users']],
};

export function LiveProvider({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const qc = useQueryClient();
  const [state, setState] = useState<LiveState>('off');
  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') return;
    let es: EventSource | null = null;
    let wasDown = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingKeys = new Set<string>();
    let flushDelay = INVALIDATE_DELAY_MS;
    let lastFlush = 0;
    let failures = 0;
    const scheduleFlush = () => {
      if (flushTimer) return;
      if (Date.now() - lastFlush > INVALIDATE_QUIET_MS) flushDelay = INVALIDATE_DELAY_MS;
      flushTimer = setTimeout(flush, flushDelay * (0.9 + Math.random() * 0.2));
    };
    const flush = () => {
      flushTimer = null;
      lastFlush = Date.now();
      flushDelay = Math.min(flushDelay * 2, INVALIDATE_MAX_MS);
      for (const k of pendingKeys) qc.invalidateQueries({ queryKey: JSON.parse(k) });
      pendingKeys.clear();
    };
    const open = () => {
      retry = null;
      setState(wasDown ? 'reconnecting' : 'connecting');
      es = new EventSource('/api/v1/events');
      es.addEventListener('hello', () => {
        setState('live');
        // Nach einer Unterbrechung den bestätigten Stand vollständig neu laden
        if (wasDown) qc.invalidateQueries();
        wasDown = false;
        failures = 0;
      });
      es.addEventListener('change', (e) => {
        try {
          const { tables } = JSON.parse((e as MessageEvent).data) as { tables: string[] };
          for (const t of tables) for (const k of MAP[t] ?? []) pendingKeys.add(JSON.stringify(k));
          if (pendingKeys.size) scheduleFlush();
        } catch {
          /* ungültiges Ereignis */
        }
      });
      es.onerror = () => {
        if (!es) return;
        wasDown = true;
        setState('reconnecting');
        es?.close();
        // 1,5–3 s, dann bis 15–30 s
        retry = setTimeout(open, Math.min(RETRY_MIN_MS * 2 ** failures++, RETRY_MAX_MS) * (0.5 + Math.random() / 2));
      };
    };
    // Netzwechsel (z. B. WLAN → Mobilfunk) sofort erkennen statt auf den Abbruch der alten Verbindung zu warten
    const onOffline = () => {
      wasDown = true;
      setState('reconnecting');
      es?.close();
      if (retry) clearTimeout(retry);
    };
    const onOnline = () => {
      if (retry) clearTimeout(retry);
      es?.close();
      open();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (!hiddenTimer) {
          hiddenTimer = setTimeout(() => {
            hiddenTimer = null;
            wasDown = true;
            if (retry) clearTimeout(retry);
            retry = null;
            const old = es;
            es = null;
            old?.close();
            setState('reconnecting');
          }, HIDDEN_CLOSE_MS);
        }
        return;
      }
      if (hiddenTimer) clearTimeout(hiddenTimer);
      hiddenTimer = null;
      if (!es && !retry && navigator.onLine !== false) open();
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    open();
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      es?.close();
      if (retry) clearTimeout(retry);
      if (hiddenTimer) clearTimeout(hiddenTimer);
      if (flushTimer) clearTimeout(flushTimer);
      setState('off');
    };
  }, [enabled, qc]);
  return <Ctx.Provider value={state}>{children}</Ctx.Provider>;
}

export function useLive() {
  return useContext(Ctx);
}
