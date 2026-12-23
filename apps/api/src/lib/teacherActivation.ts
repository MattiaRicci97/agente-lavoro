import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Chi puo' diventare docente senza un invito: solo chi ha un codice consegnato
 * da Sillabo al suo istituto. I colleghi entrano poi con gli inviti.
 *
 * I codici stanno in TEACHER_ACTIVATION_CODES, separati da virgola: uno per
 * istituto, cosi' se ne ritira uno senza toccare gli altri. Senza codici
 * configurati l'unica strada e' l'invito.
 */
const MIN_LENGTH = 10;

const normalize = (code: string) => code.replace(/[\s-]/g, "").toUpperCase();
const digest = (code: string) => createHash("sha256").update(code).digest();

export function isActivationCode(candidate: unknown, configured = process.env.TEACHER_ACTIVATION_CODES ?? ""): boolean {
  if (typeof candidate !== "string" || candidate.length > 200) return false;
  const given = digest(normalize(candidate));
  return configured
    .split(",")
    .map(normalize)
    // Un codice corto si indovina a tentativi: e' come non averlo.
    .filter((code) => code.length >= MIN_LENGTH)
    .reduce((found, code) => timingSafeEqual(digest(code), given) || found, false);
}
