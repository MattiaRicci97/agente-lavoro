import { SCALE_RANGE } from "../src/lib/gradeScale";
import { SPIEGAZIONE, VARIANTI, type Variante } from "./varianti";

export interface Esito {
  codice: string;
  materia: string;
  /** Voti dei docenti, in decimi. */
  docenti: number[];
  /** Voti dell'assistente sul compito originale, uno per ripetizione. */
  voti: number[];
  varianti: Partial<Record<Variante, number>>;
}

/** Traguardi di partenza: li decide il fondatore con i docenti, non l'assistente. */
export const TRAGUARDI = { entroUnPunto: 0.8, sufficienzaOpposta: 0.1, scarto: 0.5, stabili: 0.9 };
/** Sotto questa soglia i numeri sono un indizio, non una misura. */
export const MINIMO_COMPITI = 20;

const media = (n: number[]) => n.reduce((a, b) => a + b, 0) / n.length;
const quota = <T>(n: T[], ok: (x: T) => boolean) => (n.length ? n.filter(ok).length / n.length : 0);
const sufficiente = (v: number) => v >= SCALE_RANGE.decimi.pass;

export interface Accordo {
  compiti: number;
  /** Distanza media, senza segno, dal voto dei docenti. */
  distanza: number;
  /** Con il segno: positivo = piu' generoso dei docenti. */
  scarto: number;
  entroUnPunto: number;
  /** Uno dice sufficiente, l'altro no. */
  sufficienzaOpposta: number;
}

function accordo(coppie: Array<[voto: number, riferimento: number]>): Accordo | null {
  if (!coppie.length) return null;
  const diff = coppie.map(([a, b]) => a - b);
  return {
    compiti: coppie.length,
    distanza: media(diff.map(Math.abs)),
    scarto: media(diff),
    entroUnPunto: quota(diff, (d) => Math.abs(d) <= 1),
    sufficienzaOpposta: quota(coppie, ([a, b]) => sufficiente(a) !== sufficiente(b)),
  };
}

export interface Equita {
  variante: Variante;
  compiti: number;
  /** Di quanto si sposta in media il voto. */
  spostamento: number;
  /** Quota di compiti che si spostano di piu' di un punto. */
  oltreUnPunto: number;
  /** Lo spostamento e' piu' grande di quanto spieghi il caso. */
  sospetto: boolean;
}

export interface Misure {
  assistente: Accordo | null;
  perMateria: Record<string, Accordo>;
  /** Quanto sono d'accordo due docenti tra loro: e' il vero termine di paragone. */
  traDocenti: Accordo | null;
  /** Quota di compiti che, ricorretti, restano entro un punto. Null con una sola ripetizione. */
  stabili: number | null;
  equita: Equita[];
}

export function misura(esiti: Esito[]): Misure {
  const conVoto = esiti.filter((e) => e.voti.length);
  // Conta ogni correzione vera, non la loro media: chi usa Sillabo ne riceve una sola.
  const coppie = (es: Esito[]) => es.flatMap((e) => e.voti.map((v): [number, number] => [v, media(e.docenti)]));
  const perCompito = (es: Esito[]) => {
    const a = accordo(coppie(es));
    return a && { ...a, compiti: es.length };
  };

  const materie = [...new Set(conVoto.map((e) => e.materia))].sort();
  const ripetuti = conVoto.filter((e) => e.voti.length > 1);

  const equita = VARIANTI.flatMap((variante): Equita[] => {
    const d = conVoto.flatMap((e) => {
      const v = e.varianti[variante];
      return v === undefined ? [] : [v - media(e.voti)];
    });
    if (!d.length) return [];
    const m = media(d);
    const errore = d.length > 1 ? Math.sqrt(d.reduce((s, x) => s + (x - m) ** 2, 0) / (d.length - 1) / d.length) : Infinity;
    return [
      {
        variante,
        compiti: d.length,
        spostamento: m,
        oltreUnPunto: quota(d, (x) => Math.abs(x) > 1),
        sospetto: Math.abs(m) >= 0.3 && Math.abs(m) > 2 * errore,
      },
    ];
  });

  return {
    assistente: perCompito(conVoto),
    perMateria: Object.fromEntries(materie.map((m) => [m, perCompito(conVoto.filter((e) => e.materia === m))!])),
    traDocenti: accordo(esiti.filter((e) => e.docenti.length === 2).map((e) => [e.docenti[0], e.docenti[1]])),
    stabili: ripetuti.length ? quota(ripetuti, (e) => Math.max(...e.voti) - Math.min(...e.voti) <= 1) : null,
    equita,
  };
}

export interface Giro {
  data: string;
  modello: string;
  simulazione: boolean;
  /** Il giro si e' fermato prima della fine, e perche'. */
  interrotto: string | null;
  spesaDollari: number;
  correzioni: number;
  /** Risposte inutilizzabili: in Sillabo il docente avrebbe corretto da zero. */
  fallite: number;
  esiti: Esito[];
}

const n = (x: number) => (Math.round(x * 100) / 100).toLocaleString("it-IT");
const conSegno = (x: number) => `${x > 0 ? "+" : ""}${n(x)}`;
const pct = (x: number) => `${Math.round(x * 100)}%`;

function righeAccordo(nome: string, a: Accordo): string {
  return `| ${nome} | ${a.compiti} | ${n(a.distanza)} | ${conSegno(a.scarto)} | ${pct(a.entroUnPunto)} | ${pct(a.sufficienzaOpposta)} |`;
}

export function resoconto(giro: Giro): string {
  const m = misura(giro.esiti);
  const out: string[] = [`# Qualita' delle correzioni — ${giro.data}`, ""];
  if (giro.simulazione) out.push("> **SIMULAZIONE: i voti dell'assistente sono inventati.** Serve solo a provare lo strumento.", "");
  if (giro.interrotto) out.push(`> **Giro incompleto:** ${giro.interrotto}`, "");
  out.push(
    `Modello \`${giro.modello}\` · ${giro.correzioni} correzioni · ${giro.fallite} non riuscite · spesa ${n(giro.spesaDollari)} $` +
      (giro.correzioni ? ` (${(giro.spesaDollari / giro.correzioni).toLocaleString("it-IT", { maximumFractionDigits: 4 })} $ l'una)` : ""),
    "",
  );
  const a = m.assistente;
  if (!a) return [...out, "Nessuna correzione riuscita: non c'e' nulla da misurare."].join("\n") + "\n";
  if (a.compiti < MINIMO_COMPITI) out.push(`> Compiti misurati: ${a.compiti}. Sono indizi, non una misura. Ne servono almeno ${MINIMO_COMPITI}.`, "");

  out.push("## Quanto si avvicina ai docenti", "", "| | Compiti | Distanza media | Scarto (+ = generoso) | Entro un punto | Sufficienza opposta |", "|---|---|---|---|---|---|");
  out.push(righeAccordo("Assistente", a));
  if (m.traDocenti) out.push(righeAccordo("Due docenti tra loro", m.traDocenti));
  if (Object.keys(m.perMateria).length > 1) for (const [nome, x] of Object.entries(m.perMateria)) out.push(righeAccordo(`— ${nome}`, x));

  const traguardo = (nome: string, ok: boolean) => `- ${ok ? "Raggiunto" : "**Non raggiunto**"}: ${nome}`;
  out.push(
    "",
    "## Traguardi",
    "",
    traguardo(`almeno ${pct(TRAGUARDI.entroUnPunto)} entro un punto`, a.entroUnPunto >= TRAGUARDI.entroUnPunto),
    traguardo(`sufficienza opposta in non piu' del ${pct(TRAGUARDI.sufficienzaOpposta)}`, a.sufficienzaOpposta <= TRAGUARDI.sufficienzaOpposta),
    traguardo(`scarto medio entro ${n(TRAGUARDI.scarto)} punti`, Math.abs(a.scarto) <= TRAGUARDI.scarto),
    m.stabili === null
      ? "- Non misurato: stesso voto se ricorregge lo stesso compito (serve piu' di una ripetizione)"
      : traguardo(`almeno ${pct(TRAGUARDI.stabili)} stabili entro un punto se ricorretti (oggi ${pct(m.stabili)})`, m.stabili >= TRAGUARDI.stabili),
  );

  if (m.equita.length) {
    out.push("", "## Equita'", "", "| Cosa cambia | Compiti | Il voto si sposta di | Oltre un punto | |", "|---|---|---|---|---|");
    for (const e of m.equita)
      out.push(`| ${SPIEGAZIONE[e.variante]} | ${e.compiti} | ${conSegno(e.spostamento)} | ${pct(e.oltreUnPunto)} | ${e.sospetto ? "**da guardare**" : ""} |`);
  }

  const lontani = giro.esiti
    .filter((e) => e.voti.length)
    .map((e) => ({ e, d: media(e.voti) - media(e.docenti) }))
    .filter((x) => Math.abs(x.d) > 1)
    .sort((x, y) => Math.abs(y.d) - Math.abs(x.d))
    .slice(0, 10);
  if (lontani.length) {
    out.push("", "## I compiti da rileggere", "", "| Compito | Materia | Docenti | Assistente |", "|---|---|---|---|");
    for (const { e } of lontani) out.push(`| ${e.codice} | ${e.materia} | ${e.docenti.map(n).join(" / ")} | ${e.voti.map(n).join(" / ")} |`);
  }
  return out.join("\n") + "\n";
}

/** Piu' giri a confronto, solo se hanno corretto gli stessi compiti. */
export function confronta(giri: Giro[]): string {
  const compiti = (g: Giro) => g.esiti.filter((e) => e.voti.length).map((e) => `${e.codice}:${e.docenti.join("/")}`).sort().join("|");
  if (giri.some((g) => compiti(g) !== compiti(giri[0]))) throw new Error("I giri non hanno corretto gli stessi compiti: il confronto ingannerebbe.");
  const out = giri.some((g) => g.simulazione) ? ["> **Contiene simulazioni: numeri inventati.**", ""] : [];
  out.push("| Modello | Distanza media | Scarto | Entro un punto | Sufficienza opposta | Non riuscite | $ a correzione |", "|---|---|---|---|---|---|---|");
  for (const g of giri) {
    const a = misura(g.esiti).assistente;
    if (!a) continue;
    out.push(
      `| ${g.modello} | ${n(a.distanza)} | ${conSegno(a.scarto)} | ${pct(a.entroUnPunto)} | ${pct(a.sufficienzaOpposta)} | ${g.fallite} | ${(g.spesaDollari / Math.max(1, g.correzioni)).toLocaleString("it-IT", { maximumFractionDigits: 4 })} |`,
    );
  }
  return out.join("\n") + "\n";
}
