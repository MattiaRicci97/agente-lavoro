import { pgTable, serial, text, timestamp, integer, primaryKey } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { classesTable } from "./classes";
import { teachersTable } from "./teachers";

export const materialsTable = pgTable("materials", {
  id: serial("id").primaryKey(),
  /**
   * Docente che ha caricato il materiale. Nullable per i materiali creati
   * prima dell'introduzione dell'autore (vengono riassegnati dal setup).
   */
  teacherId: integer("teacher_id").references(() => teachersTable.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  subject: text("subject").notNull(),
  gradeLevel: text("grade_level").notNull(),
  content: text("content").notNull(),
  fileUrl: text("file_url"),
  fileName: text("file_name"),
  curriculumTopic: text("curriculum_topic"),
  curriculumSubtopic: text("curriculum_subtopic"),
  simplifiedContent: text("simplified_content"),
  /** "documento" (dispensa, capitolo, appunti) | "lezione" (trascrizione di una lezione). */
  kind: text("kind").notNull().default("documento"),
  /** Per le lezioni: il giorno in cui si e' tenuta (YYYY-MM-DD). */
  lessonDate: text("lesson_date"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}).enableRLS();

export const materialClassesTable = pgTable(
  "material_classes",
  {
    materialId: integer("material_id")
      .notNull()
      .references(() => materialsTable.id, { onDelete: "cascade" }),
    classId: integer("class_id")
      .notNull()
      .references(() => classesTable.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.materialId, table.classId] })],
).enableRLS();

export const insertMaterialSchema = createInsertSchema(materialsTable).omit({
  id: true,
  createdAt: true,
  teacherId: true,
  curriculumTopic: true,
  curriculumSubtopic: true,
  simplifiedContent: true,
  kind: true,
  lessonDate: true,
});
export type InsertMaterial = z.infer<typeof insertMaterialSchema>;
export type Material = typeof materialsTable.$inferSelect;
export type MaterialClass = typeof materialClassesTable.$inferSelect;
