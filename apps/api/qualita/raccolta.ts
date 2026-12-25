import { z } from "zod/v4";
import { EXAM_TYPES, isSpokenAssignment } from "../src/lib/examTypes";
import { parseRubric } from "../src/lib/rubric";

/**
 * La raccolta: compiti gia' corretti da docenti, contro cui si misura
 * l'assistente. Non sta mai nel repository, che e' pubblico (vedi esegui.ts).
 */
const Voto = z.number().min(1).max(10);

export const CompitoSchema = z.object({
  codice: z.string().trim().min(1).max(20),
  materia: z.string().trim().min(2).max(60),
  anno: z.string().trim().min(1).max(40),
  tipo: z.enum(EXAM_TYPES).refine((t) => !isSpokenAssignment(t), "le esposizioni a voce non si misurano qui"),
  traccia: z.string().trim().min(5).max(20_000),
  griglia: z.array(z.object({ name: z.string(), description: z.string().default(""), weight: z.number() })).default([]),
  elaborato: z.string().trim().min(5).max(30_000),
  /** Uno o due voti in decimi, dati dai docenti senza vedere quello dell'assistente. */
  voti: z.array(Voto).min(1).max(2),
  origine: z.enum(["scritto_dal_docente", "compito_vero"]),
});
export type Compito = z.infer<typeof CompitoSchema>;

export const RaccoltaSchema = z.object({
  /** Una raccolta inventata serve solo a provare lo strumento. */
  finta: z.boolean().default(false),
  compiti: z.array(CompitoSchema).min(1).max(500),
});
export type Raccolta = z.infer<typeof RaccoltaSchema>;

/**
 * Indizi di dati personali. Riconosce solo cio' che ha una forma tipica: un
 * nome nel mezzo di un testo lo vede soltanto chi rilegge.
 */
const PERSONALI: Array<[cosa: string, re: RegExp]> = [
  ["un indirizzo email", /[\w.+-]+@[\w-]+\.[a-z]{2,}/i],
  ["un codice fiscale", /\b[A-Z]{6}\d{2}[A-Z]\d{2}[A-Z]\d{3}[A-Z]\b/i],
  ["un numero di telefono", /(?<![\d.,])(?:\+39[ .-]?)?3\d{2}[ .-]?\d{3}[ .-]?\d{4}(?![\d.,])/],
  ["un nome dichiarato", /(?:^|\n)[ \t]*(?:nome(?: e cognome)?|cognome|alunn[oa]|studente(?:ssa)?)[ \t]*:[ \t]*\S/i],
];

export function datiPersonali(testo: string): string[] {
  return PERSONALI.filter(([, re]) => re.test(testo)).map(([cosa]) => cosa);
}

/** Legge la raccolta e dice tutto cio' che non va, in parole semplici. */
export function leggiRaccolta(raw: unknown): { raccolta: Raccolta | null; problemi: string[] } {
  const parsed = RaccoltaSchema.safeParse(raw);
  if (!parsed.success) {
    const compiti = (raw as { compiti?: Array<{ codice?: string }> } | null)?.compiti;
    return {
      raccolta: null,
      problemi: parsed.error.issues.map((i) => {
        const [first, index, ...campo] = i.path;
        const dove =
          first === "compiti" && typeof index === "number"
            ? `Compito ${compiti?.[index]?.codice || `n. ${index + 1}`}, ${campo.join(".") || "riga"}`
            : i.path.join(".") || "Raccolta";
        return `${dove}: ${i.message}`;
      }),
    };
  }
  const problemi: string[] = [];
  const visti = new Set<string>();
  for (const c of parsed.data.compiti) {
    if (visti.has(c.codice)) problemi.push(`Compito ${c.codice}: codice ripetuto`);
    visti.add(c.codice);
    for (const cosa of datiPersonali(`${c.traccia}\n${c.elaborato}`)) problemi.push(`Compito ${c.codice}: sembra contenere ${cosa}`);
    if (c.griglia.length) {
      try {
        c.griglia = parseRubric(c.griglia);
      } catch (err) {
        problemi.push(`Compito ${c.codice}: ${(err as Error).message}`);
      }
    }
  }
  return { raccolta: problemi.length ? null : parsed.data, problemi };
}
