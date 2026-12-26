import { pgTable, serial, integer, date, bigint, unique } from "drizzle-orm/pg-core";
import { institutionsTable } from "./institutions";

/**
 * Quanto e' costato l'assistente, per istituto e per mese: cosi' un istituto
 * che raggiunge il suo tetto non ferma gli altri. Nessun dato di persone.
 */
export const aiInstitutionUsageTable = pgTable(
  "ai_institution_usage",
  {
    id: serial("id").primaryKey(),
    institutionId: integer("institution_id")
      .notNull()
      .references(() => institutionsTable.id, { onDelete: "cascade" }),
    /** Il primo giorno del mese, in Italia (YYYY-MM-01). */
    month: date("month", { mode: "string" }).notNull(),
    /** Milionesimi di dollaro. */
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
  },
  (t) => [unique("ai_institution_usage_institution_month").on(t.institutionId, t.month)],
).enableRLS();

export type AiInstitutionUsage = typeof aiInstitutionUsageTable.$inferSelect;
