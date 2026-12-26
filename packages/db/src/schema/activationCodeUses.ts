import { pgTable, serial, text, integer, timestamp } from "drizzle-orm/pg-core";
import { teachersTable } from "./teachers";

/**
 * I codici d'istituto gia' usati: ognuno vale per una persona e per un istituto.
 * Si conserva solo l'impronta (sha256), mai il codice. Se chi l'ha usato
 * cancella l'account la riga resta, senza dire di chi era: il codice non torna valido.
 */
export const activationCodeUsesTable = pgTable("activation_code_uses", {
  id: serial("id").primaryKey(),
  codeHash: text("code_hash").notNull().unique(),
  usedByTeacherId: integer("used_by_teacher_id").references(() => teachersTable.id, { onDelete: "set null" }),
  usedAt: timestamp("used_at", { withTimezone: true }).notNull().defaultNow(),
  /** Quando il codice e' servito a creare l'istituto; null finche' non e' successo. */
  institutionCreatedAt: timestamp("institution_created_at", { withTimezone: true }),
}).enableRLS();

export type ActivationCodeUse = typeof activationCodeUsesTable.$inferSelect;
