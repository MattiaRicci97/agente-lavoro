import pino, { type DestinationStream } from "pino";
import { LoggableError } from "./loggableError";

const isProduction = process.env.NODE_ENV === "production";

const FRAME = /^\s+at \S/;
/** Nomi e codici tecnici (42P01, students_class_idx, ECONNREFUSED): mai frasi. */
const TOKEN = /^[\w.:$-]{1,80}$/;
const token = (v: unknown) => ((typeof v === "string" && TOKEN.test(v)) || typeof v === "number" ? v : undefined);

/** I punti del codice, senza le righe iniziali che ripetono il messaggio. */
function framesOf(stack: unknown): string | undefined {
  if (typeof stack !== "string") return undefined;
  const lines = stack.split("\n");
  let first = lines.length;
  while (first > 0 && FRAME.test(lines[first - 1])) first -= 1;
  return lines.slice(first).join("\n") || undefined;
}

/**
 * Cio' che si registra di un errore: che cos'e', dove e' successo e, per il
 * database, codice, tabella e vincolo. Il messaggio e gli altri campi possono
 * riportare quello che le persone hanno scritto, quindi si tiene solo cio' che
 * e' elencato qui. Vale anche per ogni causa.
 */
export function describeError(err: unknown, seen = new Set<unknown>()): Record<string, unknown> {
  if (typeof err !== "object" || err === null) return { type: typeof err };
  if (seen.has(err) || seen.size >= 10) return { type: "…" };
  seen.add(err);
  const e = err as Record<string, unknown>;
  const api = (e.error as { error?: { type?: unknown } } | undefined)?.error;
  const described: Record<string, unknown> = {
    type: token((err as object).constructor?.name) ?? "Error",
    message: err instanceof LoggableError ? err.message : undefined,
    // Database
    code: token(e.code),
    severity: token(e.severity),
    schema: token(e.schema),
    table: token(e.table),
    column: token(e.column),
    constraint: token(e.constraint),
    routine: token(e.routine),
    // Rete e servizi esterni
    syscall: token(e.syscall),
    status: token(e.status),
    statusCode: token(e.statusCode),
    requestId: token(e.requestID),
    reason: token(api?.type),
    stack: framesOf(e.stack),
    cause: e.cause === undefined ? undefined : describeError(e.cause, seen),
    errors: Array.isArray(e.errors) ? e.errors.slice(0, 5).map((x) => describeError(x, seen)) : undefined,
  };
  return Object.fromEntries(Object.entries(described).filter(([, v]) => v !== undefined));
}

/** Senza destinazione scrive dove scrive il server; i test ne passano una propria. */
export function createLogger(destination?: DestinationStream, level = process.env.LOG_LEVEL ?? "info") {
  const options: pino.LoggerOptions = {
    level,
    redact: [
      "req.headers.authorization",
      "req.headers.cookie",
      "res.headers['set-cookie']",
    ],
    serializers: { err: describeError },
    hooks: {
      // Senza un testo proprio, pino userebbe il messaggio dell'errore.
      logMethod(args, method) {
        const [first, second] = args as unknown[];
        const bare = first instanceof Error;
        if (second === undefined && (bare || (first as { err?: unknown } | null)?.err !== undefined)) {
          method.apply(this, [bare ? { err: first } : (first as object), "Errore"]);
          return;
        }
        method.apply(this, args);
      },
    },
  };
  if (destination) return pino(options, destination);
  return pino({
    ...options,
    ...(isProduction ? {} : { transport: { target: "pino-pretty", options: { colorize: true } } }),
  });
}

export const logger = createLogger();
