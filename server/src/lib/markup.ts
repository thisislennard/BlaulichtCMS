/**
 * Auszeichnung aus Fremdtext entfernen (#280). Alle Funktionen lesen die Eingabe einmal von links nach rechts: Der
 * Aufwand wächst nur mit der Länge. Reguläre Ausdrücke wie `/<[^>]*>/g` suchen dagegen bei jedem „<“ ohne „>“ erneut
 * bis zum Ende – bei langen Eingaben von außen (Mails, Feeds) blockiert das den Prozess.
 */

/** Abschnitte von `open` bis `close` entfernen; ein nicht geschlossener Abschnitt bleibt stehen. */
export function removeBetween(s: string, open: string, close: string): string {
  let out = '';
  let pos = 0;
  for (;;) {
    const a = s.indexOf(open, pos);
    const b = a < 0 ? -1 : s.indexOf(close, a + open.length);
    if (b < 0) return pos ? out + s.slice(pos) : s;
    out += s.slice(pos, a);
    pos = b + close.length;
  }
}

/** Wie `s.replace(/<[^>]*>/g, repl)`. */
export function stripTags(s: string, repl = ''): string {
  let out = '';
  let pos = 0;
  for (;;) {
    const a = s.indexOf('<', pos);
    const b = a < 0 ? -1 : s.indexOf('>', a + 1);
    if (b < 0) return pos ? out + s.slice(pos) : s;
    out += s.slice(pos, a) + repl;
    pos = b + 1;
  }
}

/**
 * Elemente samt Inhalt entfernen: jeweils vom öffnenden Tag bis zum nächsten schließenden desselben Namens. Fehlt das
 * schließende Tag, bleibt die Stelle unverändert (der Aufrufer entfernt das einzelne Tag).
 */
export function removeElements(s: string, names: readonly string[]): string {
  const list = names.join('|');
  // schließende Tags je Name, aufsteigend
  const closers = new Map<string, { start: number; end: number }[]>();
  for (const m of s.matchAll(new RegExp(`</(${list})\\s*>`, 'gi'))) {
    const n = m[1].toLowerCase();
    if (!closers.has(n)) closers.set(n, []);
    closers.get(n)!.push({ start: m.index, end: m.index + m[0].length });
  }
  if (!closers.size) return s;
  const next = new Map<string, number>();
  const open = new RegExp(`<(${list})\\b`, 'gi');
  let out = '';
  let pos = 0;
  for (let m: RegExpExecArray | null; (m = open.exec(s)); ) {
    const n = m[1].toLowerCase();
    const c = closers.get(n);
    if (!c) continue;
    let i = next.get(n) ?? 0;
    while (i < c.length && c[i].start < open.lastIndex) i++;
    next.set(n, i);
    if (i >= c.length) continue;
    out += s.slice(pos, m.index);
    pos = c[i].end;
    open.lastIndex = pos;
  }
  return pos ? out + s.slice(pos) : s;
}

export interface MarkupTag {
  /** Name in Kleinbuchstaben; leer bei `<!…>` und `<?…>` */
  name: string;
  closing: boolean;
  /** alles zwischen Name und „>“ */
  attrs: string;
}

const TAG_NAME = /(\/?)([a-z][a-z0-9]*)/iy;

/** Tags und Text der Reihe nach melden. Ein „<“, das kein Tag beginnt oder nie geschlossen wird, ist Text. */
export function scanMarkup(s: string, onText: (text: string) => void, onTag: (tag: MarkupTag) => void): void {
  let pos = 0;
  let from = 0;
  for (;;) {
    const a = s.indexOf('<', from);
    if (a < 0) break;
    const c = s[a + 1];
    TAG_NAME.lastIndex = a + 1;
    const m = TAG_NAME.exec(s);
    if (!m && c !== '!' && c !== '?') {
      from = a + 1;
      continue;
    }
    const b = s.indexOf('>', a + 1);
    if (b < 0) break;
    if (a > pos) onText(s.slice(pos, a));
    onTag(m ? { name: m[2].toLowerCase(), closing: m[1] === '/', attrs: s.slice(a + 1 + m[0].length, b) } : { name: '', closing: false, attrs: '' });
    pos = from = b + 1;
  }
  if (pos < s.length) onText(s.slice(pos));
}
