import { pgTable, serial, text, timestamp, integer } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { materialsTable } from "./materials";
import { teachersTable } from "./teachers";

/**
 * Simulazione di interrogazione orale.
 *
 * Voto e feedback prodotti dall'AI sono una PROPOSTA di valutazione: diventano
 * ufficiali solo dopo il visto del docente, che può confermarli o modificarli.
 */
export const oralSessionsTable = pgTable("oral_sessions", {
  id: serial("id").primaryKey(),
  materialId: integer("material_id")
    .notNull()
    .references(() => materialsTable.id, { onDelete: "cascade" }),
  /** Identita' dello studente: il nome da solo non basta (esistono omonimi). */
  authUserId: text("auth_user_id"),
  classId: integer("class_id"),
  studentName: text("student_name").notNull(),
  status: text("status").notNull().default("in_corso"),
  /**
   * Interrogazione su un argomento del corso (chiesta dalla chat di ripasso):
   * l'argomento e i passaggi del corso su cui verte, fissati all'avvio.
   */
  focusTopic: text("focus_topic"),
  focusContent: text("focus_content"),
  // --- Proposta dell'assistente ---
  grade: integer("grade"),
  feedback: text("feedback"),
  // --- Visto del docente ---
  /** "da_validare" | "da_confermare" (preparata da un tutor) | "validata" */
  validationStatus: text("validation_status").notNull().default("da_validare"),
  teacherGrade: integer("teacher_grade"),
  teacherFeedback: text("teacher_feedback"),
  validatedByTeacherId: integer("validated_by_teacher_id").references(() => teachersTable.id, {
    onDelete: "set null",
  }),
  validatedAt: timestamp("validated_at", { withTimezone: true }),
  /**
   * La scala in cui e' espresso il voto del docente ("decimi" | "trentesimi" |
   * "centesimi"), fissata alla consegna da quella dell'istituto. Le proposte
   * dell'assistente restano in decimi e si convertono solo per mostrarle.
   */
  gradeScale: text("grade_scale").notNull().default("decimi"),
  /** Il tutor che ha preparato la correzione, confermata poi dal docente titolare. */
  preparedByTeacherId: integer("prepared_by_teacher_id").references(() => teachersTable.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}).enableRLS();

export const insertOralSessionSchema = createInsertSchema(oralSessionsTable).omit({
  id: true,
  createdAt: true,
});
export type InsertOralSession = z.infer<typeof insertOralSessionSchema>;
export type OralSession = typeof oralSessionsTable.$inferSelect;
