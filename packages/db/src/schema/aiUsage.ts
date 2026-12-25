import { pgTable, serial, text, date, integer, bigint, unique } from "drizzle-orm/pg-core";

/**
 * Quanto e' costato l'assistente, per persona e per giorno: serve solo a
 * fermare un uso anomalo. Non c'e' traccia di cosa sia stato chiesto.
 */
export const aiUsageTable = pgTable(
  "ai_usage",
  {
    id: serial("id").primaryKey(),
    /** Il giorno in Italia (YYYY-MM-DD). */
    day: date("day", { mode: "string" }).notNull(),
    authUserId: text("auth_user_id").notNull(),
    calls: integer("calls").notNull().default(0),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    /** Milionesimi di dollaro. */
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
  },
  (t) => [unique("ai_usage_day_user").on(t.day, t.authUserId)],
).enableRLS();

export type AiUsage = typeof aiUsageTable.$inferSelect;
