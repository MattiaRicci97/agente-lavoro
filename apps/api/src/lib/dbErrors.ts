/**
 * true se il database ha rifiutato un doppione. Drizzle avvolge l'errore di
 * Postgres: il codice vero sta in `cause`.
 */
export function isUniqueViolation(err: unknown): boolean {
  for (let e = err as { code?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    if (e.code === "23505") return true;
  }
  return false;
}
