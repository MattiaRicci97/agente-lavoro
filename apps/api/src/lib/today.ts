/**
 * Il giorno di oggi in Italia (YYYY-MM-DD). Il server lavora in UTC: fra
 * mezzanotte e le due, per lui, sarebbe ancora ieri.
 */
export function todayInItaly(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Rome",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Un giorno (YYYY-MM-DD) spostato in avanti. */
export function addDaysTo(day: string, days: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
