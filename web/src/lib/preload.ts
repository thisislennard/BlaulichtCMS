/**
 * Seitenteile früh laden: Den der aufgerufenen Adresse gleich beim Start (statt erst nach der Sitzungsprüfung) und den
 * eines Verweises, sobald jemand darauf zeigt, ihn mit der Tastatur erreicht oder berührt – beim Klick ist er dann da.
 * Es werden nur Programmteile geholt, keine Daten. Im Datensparmodus entfällt das Vorausladen von Verweisen.
 */
type Loaders = (pathname: string) => (() => Promise<unknown>)[];

let running = 0;
/** Ein fehlgeschlagenes Vorausladen darf die Seite nicht neu laden (offene Eingaben) – erst der echte Aufruf zählt. */
export const isPreloading = () => running > 0;

function preload(loaders: (() => Promise<unknown>)[]) {
  for (const load of loaders) {
    running++;
    load()
      .catch(() => {})
      .finally(() => running--);
  }
}

export function installPagePreload(find: Loaders) {
  preload(find(window.location.pathname));
  const seen = new Set<string>();
  const onPoint = (e: Event) => {
    const a = (e.target as Element | null)?.closest?.('a[href^="/"]') as HTMLAnchorElement | null;
    if (!a || a.origin !== window.location.origin || seen.has(a.pathname)) return;
    if ((navigator as { connection?: { saveData?: boolean } }).connection?.saveData || navigator.onLine === false) return;
    seen.add(a.pathname);
    preload(find(a.pathname));
  };
  for (const type of ['pointerover', 'focusin', 'touchstart']) document.addEventListener(type, onPoint, { passive: true });
}
