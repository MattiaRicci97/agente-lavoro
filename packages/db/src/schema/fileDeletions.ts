import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * File da cancellare insieme ai dati di una persona. Il deposito dei file
 * accetta la cancellazione solo per i nomi scritti qui dal server: cosi' uno
 * studente non puo' far sparire da solo un compito gia' consegnato.
 */
export const fileDeletionsTable = pgTable("file_deletions", {
  objectName: text("object_name").primaryKey(),
  requestedByAuthUserId: text("requested_by_auth_user_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}).enableRLS();
