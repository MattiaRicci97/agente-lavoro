import type Anthropic from "@anthropic-ai/sdk";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { db, aiInstitutionUsageTable, aiUsageTable, studentsTable, teachersTable } from "@sillabo/db";
import { AiError } from "./aiError";
import { currentRequest, institutionIdsFor, noteLimitReached } from "./audience";
import { todayInItaly } from "./today";
import { logger } from "./logger";

/**
 * Il tetto alla spesa dell'assistente: uno al giorno per persona, uno al mese
 * per istituto, uno al mese per tutto Sillabo (l'ultima rete). Prima di ogni chiamata si prenota il costo massimo, dopo
 * si scrive quello vero: due richieste insieme non superano il tetto di nascosto.
 */

/** Dollari per milione di token (ingresso, uscita), dal listino di Anthropic. */
const PRICES: Array<[prefix: string, input: number, output: number]> = [
  ["claude-haiku-4-5", 1, 5],
  // La fascia piu' cara, quella delle richieste lunghe.
  ["claude-haiku-5-5", 0.5, 2.5],
  ["claude-sonnet-4", 3, 15],
  ["claude-sonnet-5", 2, 10],
  ["claude-opus-5-6", 4, 20],
];
/** Un modello che non e' in listino si conta caro: meglio fermarsi prima. */
const UNKNOWN_PRICE = [15, 75] as const;

/** Il modello e' in listino? Se no, il tetto si basa su un prezzo prudente, non su quello vero. */
export const isPriced = (model: string): boolean => PRICES.some(([prefix]) => model.startsWith(prefix));

export function costMicros(
  model: string,
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
  },
): number {
  const known = PRICES.find(([prefix]) => model.startsWith(prefix));
  const [input, output] = known ? [known[1], known[2]] : UNKNOWN_PRICE;
  const inputEquivalent =
    usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) * 2 + (usage.cache_read_input_tokens ?? 0) * 0.1;
  return Math.ceil(inputEquivalent * input + usage.output_tokens * output);
}

function limit(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  const value = raw ? Number(raw.replace(",", ".")) : fallback;
  // Il database confronta numeri interi: 4,1 * 1.000.000 in virgola mobile non lo e'.
  return Math.round((Number.isFinite(value) && value >= 0 ? value : fallback) * 1_000_000);
}

export const limits = () => ({
  student: limit("AI_LIMIT_STUDENT_DAILY_USD", 0.5),
  teacher: limit("AI_LIMIT_TEACHER_DAILY_USD", 3),
  institution: limit("AI_LIMIT_INSTITUTION_MONTHLY_USD", 20),
  month: limit("AI_LIMIT_MONTHLY_USD", 50),
});

const REACHED = {
  person: "Per oggi hai raggiunto il limite di uso dell'assistente. Riprende domani: tutto il resto di Sillabo funziona.",
  month: "L'assistente ha raggiunto il limite di spesa di questo mese ed è in pausa. Tutto il resto di Sillabo funziona.",
  institution:
    "L'assistente ha raggiunto il limite di questo mese per il tuo istituto ed è in pausa fino al mese prossimo. Tutto il resto di Sillabo funziona.",
  outsider: "L'assistente si attiva quando entri in un corso.",
};

/** Il tetto e' stato raggiunto: riprovare subito non serve. */
export class AiLimitError extends AiError {
  constructor(readonly limit: keyof typeof REACHED) {
    super(REACHED[limit]);
    noteLimitReached(REACHED[limit]);
  }
}

/** Stima prudente dei token in ingresso: circa 3 caratteri l'uno; immagini e PDF a parte. */
function estimateInput(params: Anthropic.MessageCreateParamsNonStreaming): number {
  let attachments = 0;
  const text = JSON.stringify([params.system, params.messages, params.tools], (key, value) => {
    if (key !== "data" || typeof value !== "string" || value.length < 1000) return value;
    attachments += 1;
    return "";
  });
  return Math.ceil(text.length / 3) + attachments * 5000;
}

export interface Reservation {
  model: string;
  day: string;
  authUserId: string;
  micros: number;
  /** L'istituto a cui e' addebitata, con il primo giorno del mese; null per chi non ne ha. */
  institution: { id: number; month: string } | null;
}

/** Avvisi gia' scritti nel registro da questo processo: uno per istituto, mese e soglia. */
const warned = new Set<string>();
function warnOnce(level: "80" | "100", institutionId: number, month: string, spentMicros: number): void {
  const key = `${institutionId} ${month} ${level}`;
  if (warned.has(key)) return;
  warned.add(key);
  const data = { institutionId, month, spentMicros, limitMicros: limits().institution };
  if (level === "100") logger.error(data, "Tetto mensile dell'assistente raggiunto per un istituto");
  else logger.warn(data, "Un istituto ha superato l'80% del tetto mensile dell'assistente");
}

/** Gli istituti, in ordine di id, che possono ancora coprire questa spesa. */
async function institutionsWithRoom(ids: number[], month: string, micros: number): Promise<number[]> {
  if (!ids.length) return [];
  const rows = await db
    .select({ id: aiInstitutionUsageTable.institutionId, spent: aiInstitutionUsageTable.costMicros })
    .from(aiInstitutionUsageTable)
    .where(and(eq(aiInstitutionUsageTable.month, month), inArray(aiInstitutionUsageTable.institutionId, ids)));
  const spent = new Map(rows.map((r) => [r.id, r.spent]));
  return ids.filter((id) => {
    const room = (spent.get(id) ?? 0) + micros <= limits().institution;
    if (!room) warnOnce("100", id, month, spent.get(id) ?? 0);
    return room;
  });
}

async function dailyLimitFor(authUserId: string): Promise<number> {
  const [teacher] = await db.select({ id: teachersTable.id }).from(teachersTable).where(eq(teachersTable.authUserId, authUserId));
  if (teacher) return limits().teacher;
  const [student] = await db.select({ id: studentsTable.id }).from(studentsTable).where(eq(studentsTable.authUserId, authUserId)).limit(1);
  // Un account appena creato, senza corso, non puo' spendere: se ne aprono quanti se ne vuole.
  if (!student) throw new AiLimitError("outsider");
  return limits().student;
}

export async function reserveSpend(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Reservation> {
  const authUserId = currentRequest()?.authUserId ?? "sistema";
  const day = todayInItaly();
  const month = `${day.slice(0, 7)}-01`;
  const micros = costMicros(params.model, { input_tokens: estimateInput(params), output_tokens: params.max_tokens });
  const daily = authUserId === "sistema" ? limits().teacher : await dailyLimitFor(authUserId);

  const [{ spent }] = await db
    .select({ spent: sql<string>`COALESCE(SUM(${aiUsageTable.costMicros}), 0)` })
    .from(aiUsageTable)
    .where(gte(aiUsageTable.day, month));
  if (Number(spent) >= limits().month) {
    logger.error({ spentMicros: Number(spent) }, "Tetto mensile dell'assistente raggiunto");
    throw new AiLimitError("month");
  }
  // Prima il limite che dura di piu': a chi ha l'istituto fermo non si dice "riprende domani".
  const institutions = authUserId === "sistema" ? [] : (await institutionIdsFor(authUserId)).sort((a, b) => a - b);
  const withRoom = await institutionsWithRoom(institutions, month, micros);
  if (institutions.length && !withRoom.length) throw new AiLimitError("institution");
  if (daily <= 0) throw new AiLimitError("person");

  // Le due prenotazioni valgono insieme o per niente. L'ordine delle scritture e'
  // sempre lo stesso (persona, poi istituti per id), qui e in settleSpend: cosi'
  // due richieste non si aspettano a vicenda.
  return db.transaction(async (tx) => {
    // Controllo e prenotazione in un colpo solo: due richieste insieme non passano entrambe.
    const [row] = await tx
      .insert(aiUsageTable)
      .values({ day, authUserId, calls: 1, costMicros: micros })
      .onConflictDoUpdate({
        target: [aiUsageTable.day, aiUsageTable.authUserId],
        set: { calls: sql`${aiUsageTable.calls} + 1`, costMicros: sql`${aiUsageTable.costMicros} + ${micros}` },
        setWhere: sql`${aiUsageTable.costMicros} < ${daily}`,
      })
      .returning({ id: aiUsageTable.id });
    if (!row) throw new AiLimitError("person");
    const reservation = { model: params.model, day, authUserId, micros };
    if (!institutions.length) return { ...reservation, institution: null };

    const cap = limits().institution;
    for (const id of withRoom) {
      const [charged] = await tx
        .insert(aiInstitutionUsageTable)
        .values({ institutionId: id, month, costMicros: micros })
        .onConflictDoUpdate({
          target: [aiInstitutionUsageTable.institutionId, aiInstitutionUsageTable.month],
          set: { costMicros: sql`${aiInstitutionUsageTable.costMicros} + ${micros}` },
          setWhere: sql`${aiInstitutionUsageTable.costMicros} + ${micros} <= ${cap}`,
        })
        .returning({ spent: aiInstitutionUsageTable.costMicros });
      if (!charged) continue;
      if (charged.spent > cap * 0.8) warnOnce("80", id, month, charged.spent);
      return { ...reservation, institution: { id, month } };
    }
    throw new AiLimitError("institution");
  });
}

/** Sostituisce la prenotazione con il costo vero (zero se la chiamata e' fallita). */
export async function settleSpend(r: Reservation, usage: Anthropic.Usage | null): Promise<void> {
  const real = usage ? costMicros(r.model, usage) : 0;
  try {
    await db.transaction(async (tx) => {
      await tx
        .update(aiUsageTable)
        .set({
          costMicros: sql`${aiUsageTable.costMicros} + ${real - r.micros}`,
          inputTokens: sql`${aiUsageTable.inputTokens} + ${usage?.input_tokens ?? 0}`,
          outputTokens: sql`${aiUsageTable.outputTokens} + ${usage?.output_tokens ?? 0}`,
        })
        .where(and(eq(aiUsageTable.day, r.day), eq(aiUsageTable.authUserId, r.authUserId)));
      if (!r.institution) return;
      await tx
        .update(aiInstitutionUsageTable)
        .set({ costMicros: sql`${aiInstitutionUsageTable.costMicros} + ${real - r.micros}` })
        .where(and(eq(aiInstitutionUsageTable.institutionId, r.institution.id), eq(aiInstitutionUsageTable.month, r.institution.month)));
    });
  } catch (err) {
    // Resta la prenotazione, piu' alta del vero: la risposta non va persa per questo.
    logger.error({ err }, "Consumo dell'assistente non registrato");
  }
}
