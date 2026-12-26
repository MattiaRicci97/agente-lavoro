import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { db, activationCodeUsesTable } from "@sillabo/db";

/**
 * Chi puo' diventare docente senza un invito: solo chi ha un codice consegnato
 * da Sillabo al suo istituto. I colleghi entrano poi con gli inviti.
 *
 * I codici stanno in TEACHER_ACTIVATION_CODES, separati da virgola: uno per
 * istituto, cosi' se ne ritira uno senza toccare gli altri. Senza codici
 * configurati l'unica strada e' l'invito.
 *
 * Ogni codice vale una volta: per una persona e per un istituto. Quelli usati
 * si ricordano in activation_code_uses, con la sola impronta.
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

export const INVALID_CODE = "Codice non valido. Controllalo, o chiedi all'amministratore del tuo istituto un invito.";
const USED_CODE = "Questo codice è già stato usato. Se il tuo istituto usa già Sillabo, chiedi un invito a un collega.";
const CODE_NEEDED =
  "Per creare un istituto serve un codice di Sillabo. Se il tuo istituto usa già Sillabo, chiedi un invito all'amministratore.";

/** Il codice manca, non vale o e' gia' stato usato: il messaggio e' per chi lo ha scritto. */
export class ActivationRefused extends Error {}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Segna il codice come usato da questo docente. Di due richieste insieme ne passa una: l'altra aspetta e viene rifiutata. */
export async function useActivationCode(tx: Tx, code: string, teacherId: number, institutionCreatedAt: Date | null = null): Promise<void> {
  if (!isActivationCode(code)) throw new ActivationRefused(INVALID_CODE);
  const [use] = await tx
    .insert(activationCodeUsesTable)
    .values({ codeHash: digest(normalize(code)).toString("hex"), usedByTeacherId: teacherId, institutionCreatedAt })
    .onConflictDoNothing({ target: activationCodeUsesTable.codeHash })
    .returning({ id: activationCodeUsesTable.id });
  if (!use) throw new ActivationRefused(USED_CODE);
}

/** Un istituto per codice: vale quello con cui il docente e' entrato, se non l'ha ancora speso, altrimenti uno nuovo. */
export async function spendCodeForInstitution(tx: Tx, teacherId: number, newCode: string | undefined): Promise<void> {
  const own = await tx
    .update(activationCodeUsesTable)
    .set({ institutionCreatedAt: new Date() })
    .where(and(eq(activationCodeUsesTable.usedByTeacherId, teacherId), isNull(activationCodeUsesTable.institutionCreatedAt)))
    .returning({ id: activationCodeUsesTable.id });
  if (own.length) return;
  if (!newCode?.trim()) throw new ActivationRefused(CODE_NEEDED);
  await useActivationCode(tx, newCode, teacherId, new Date());
}
