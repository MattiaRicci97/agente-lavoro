import type Anthropic from "@anthropic-ai/sdk";
import { and, eq, gte, sql } from "drizzle-orm";
import { db, aiUsageTable, studentsTable, teachersTable } from "@sillabo/db";
import { AiError } from "./aiError";
import { currentRequest, noteLimitReached } from "./audience";
import { todayInItaly } from "./today";
import { logger } from "./logger";

/**
 * Il tetto alla spesa dell'assistente: uno al giorno per persona, uno al mese
 * per tutto Sillabo. Prima di ogni chiamata si prenota il costo massimo, dopo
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
  month: limit("AI_LIMIT_MONTHLY_USD", 50),
});

const REACHED = {
  person: "Per oggi hai raggiunto il limite di uso dell'assistente. Riprende domani: tutto il resto di Sillabo funziona.",
  month: "L'assistente ha raggiunto il limite di spesa di questo mese ed è in pausa. Tutto il resto di Sillabo funziona.",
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
  const micros = costMicros(params.model, { input_tokens: estimateInput(params), output_tokens: params.max_tokens });
  const daily = authUserId === "sistema" ? limits().teacher : await dailyLimitFor(authUserId);

  const [{ spent }] = await db
    .select({ spent: sql<string>`COALESCE(SUM(${aiUsageTable.costMicros}), 0)` })
    .from(aiUsageTable)
    .where(gte(aiUsageTable.day, `${day.slice(0, 7)}-01`));
  if (Number(spent) >= limits().month) {
    logger.error({ spentMicros: Number(spent) }, "Tetto mensile dell'assistente raggiunto");
    throw new AiLimitError("month");
  }
  if (daily <= 0) throw new AiLimitError("person");

  // Controllo e prenotazione in un colpo solo: due richieste insieme non passano entrambe.
  const [row] = await db
    .insert(aiUsageTable)
    .values({ day, authUserId, calls: 1, costMicros: micros })
    .onConflictDoUpdate({
      target: [aiUsageTable.day, aiUsageTable.authUserId],
      set: { calls: sql`${aiUsageTable.calls} + 1`, costMicros: sql`${aiUsageTable.costMicros} + ${micros}` },
      setWhere: sql`${aiUsageTable.costMicros} < ${daily}`,
    })
    .returning({ id: aiUsageTable.id });
  if (!row) throw new AiLimitError("person");
  return { model: params.model, day, authUserId, micros };
}

/** Sostituisce la prenotazione con il costo vero (zero se la chiamata e' fallita). */
export async function settleSpend(r: Reservation, usage: Anthropic.Usage | null): Promise<void> {
  const real = usage ? costMicros(r.model, usage) : 0;
  try {
    await db
      .update(aiUsageTable)
      .set({
        costMicros: sql`${aiUsageTable.costMicros} + ${real - r.micros}`,
        inputTokens: sql`${aiUsageTable.inputTokens} + ${usage?.input_tokens ?? 0}`,
        outputTokens: sql`${aiUsageTable.outputTokens} + ${usage?.output_tokens ?? 0}`,
      })
      .where(and(eq(aiUsageTable.day, r.day), eq(aiUsageTable.authUserId, r.authUserId)));
  } catch (err) {
    // Resta la prenotazione, piu' alta del vero: la risposta non va persa per questo.
    logger.error({ err }, "Consumo dell'assistente non registrato");
  }
}
