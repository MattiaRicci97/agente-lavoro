/**
 * I nomi degli studenti non escono da Sillabo.
 *
 * All'assistente del docente si mandano codici ("Studente 3"); quando torna la
 * risposta, i codici ridiventano nomi. Anche cio' che scrive il docente viene
 * convertito: se chiede "come va Marta?", parte "come va Studente 3?".
 */
export interface Pseudonyms {
  codeFor(studentId: number): string;
  hide(text: string): string;
  reveal(text: string): string;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wholeWord = (s: string, flags: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(s)}(?![\\p{L}\\p{N}])`, flags);

export function pseudonyms(students: Array<{ id: number; name: string }>): Pseudonyms {
  const roster = students
    .slice()
    .sort((a, b) => a.id - b.id)
    .map((s, i) => ({ id: s.id, name: s.name.trim(), code: `Studente ${i + 1}` }));
  const codeById = new Map(roster.map((s) => [s.id, s.code]));
  const nameByCode = new Map(roster.map((s) => [s.code, s.name]));

  // Prima i nomi completi (dal piu' lungo), poi i singoli nomi e cognomi.
  const byText = new Map<string, Set<string>>();
  const add = (key: string, code: string) => {
    if (key.length >= 2) byText.set(key, (byText.get(key) ?? new Set()).add(code));
  };
  const full = new Set<string>();
  for (const s of roster) {
    add(s.name, s.code);
    full.add(s.name);
    const parts = s.name.split(/\s+/).filter(Boolean);
    if (parts.length > 1) {
      const reversed = parts.slice().reverse().join(" ");
      add(reversed, s.code);
      full.add(reversed);
      for (const p of parts) if (p.length >= 3) add(p, s.code);
    }
  }
  const rules = Array.from(byText.entries())
    .sort((a, b) => b[0].length - a[0].length)
    // Il nome completo si riconosce comunque sia scritto; una parola sola
    // soltanto con l'iniziale maiuscola ("Rosa" si', "rosa" no).
    .map(([key, codes]) => ({ re: wholeWord(key, full.has(key) ? "giu" : "gu"), to: Array.from(codes).join(" o ") }));

  return {
    codeFor: (id) => codeById.get(id) ?? "Studente non in elenco",
    hide: (text) => rules.reduce((t, r) => t.replace(r.re, r.to), text),
    reveal: (text) => text.replace(/Studente \d+/g, (code) => nameByCode.get(code) ?? code),
  };
}
