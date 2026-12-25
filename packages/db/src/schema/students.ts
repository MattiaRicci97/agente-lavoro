import { pgTable, serial, text, timestamp, integer, boolean, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { classesTable } from "./classes";

/**
 * L'iscrizione di una persona a una classe (o corso). Chi segue piu' corsi ha
 * una riga per ciascuno: padronanza, voti e note restano separati corso per
 * corso, cosi' un docente vede solo il proprio.
 */
export const studentsTable = pgTable("students", {
  id: serial("id").primaryKey(),
  classId: integer("class_id")
    .notNull()
    .references(() => classesTable.id, { onDelete: "cascade" }),
  authUserId: text("auth_user_id"),
  name: text("name").notNull(),
  besDsa: boolean("bes_dsa").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("students_class_user_idx").on(t.classId, t.authUserId)]).enableRLS();

export const insertStudentSchema = createInsertSchema(studentsTable).omit({
  id: true,
  createdAt: true,
});
export type InsertStudent = z.infer<typeof insertStudentSchema>;
export type Student = typeof studentsTable.$inferSelect;
