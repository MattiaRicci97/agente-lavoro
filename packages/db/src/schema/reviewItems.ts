import { pgTable, serial, text, timestamp, integer, date } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { materialsTable } from "./materials";
import { studentsTable } from "./students";

export const reviewItemsTable = pgTable("review_items", {
  id: serial("id").primaryKey(),
  materialId: integer("material_id")
    .notNull()
    .references(() => materialsTable.id, { onDelete: "cascade" }),
  /** L'iscrizione di chi ripassa. Vuota nelle righe piu' vecchie: quelle non si mostrano a nessuno. */
  studentId: integer("student_id").references(() => studentsTable.id, { onDelete: "cascade" }),
  /** Il nome al momento del ripasso: un'etichetta, non dice di chi e'. */
  studentName: text("student_name").notNull(),
  topic: text("topic").notNull(),
  dueDate: date("due_date", { mode: "string" }).notNull(),
  status: text("status").notNull().default("da_fare"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}).enableRLS();

export const insertReviewItemSchema = createInsertSchema(reviewItemsTable).omit({
  id: true,
  createdAt: true,
});
export type InsertReviewItem = z.infer<typeof insertReviewItemSchema>;
export type ReviewItem = typeof reviewItemsTable.$inferSelect;
