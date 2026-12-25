import { Router, type IRouter } from "express";
import { and, inArray, desc } from "drizzle-orm";
import { z } from "zod/v4";
import {
  db,
  classesTable,
  studentsTable,
  materialsTable,
  materialClassesTable,
  quizAttemptsTable,
  oralSessionsTable,
  reviewItemsTable,
} from "@sillabo/db";
import type { GradedAnswerRecord } from "@sillabo/db";
import { requireTeacher } from "../middlewares/auth";
import { teacherClassIds } from "../lib/classAccess";
import { askTeacherAssistant } from "../lib/ai";
import { pseudonyms, type Pseudonyms } from "../lib/pseudonyms";
import { formatGrade, isGradeScale } from "../lib/gradeScale";
import { buildClassMap } from "./classMap";

const router: IRouter = Router();

const AskSchema = z.object({
  question: z.string().trim().min(1).max(2000),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(4000) }))
    .max(12)
    .default([]),
});

/** Raccoglie un quadro sintetico dei dati delle classi del docente per l'AI. */
async function buildClassSnapshot(teacherId: number): Promise<{ snapshot: string; names: Pseudonyms }> {
  const ids = await teacherClassIds(teacherId);
  const classes = ids.length
    ? await db.select().from(classesTable).where(inArray(classesTable.id, ids))
    : [];
  if (!classes.length) return { snapshot: "Il docente non ha ancora classi.", names: pseudonyms([]) };

  const classIds = classes.map((c) => c.id);
  const students = await db.select().from(studentsTable).where(inArray(studentsTable.classId, classIds));

  const names = pseudonyms(students);
  const byUser = new Map(students.filter((s) => s.authUserId).map((s) => [`${s.classId}|${s.authUserId}`, s]));
  const byName = new Map(students.map((s) => [`${s.classId}|${s.name}`, s]));
  /** Il codice di chi ha svolto una prova; null se non e' (piu') in classe. */
  const codeOf = (row: { authUserId: string | null; classId: number | null; studentName: string }) => {
    const s = (row.authUserId ? byUser.get(`${row.classId}|${row.authUserId}`) : undefined) ?? byName.get(`${row.classId}|${row.studentName}`);
    return s ? names.codeFor(s.id) : null;
  };

  const materialLinks = await db
    .select({ materialId: materialClassesTable.materialId, classId: materialClassesTable.classId })
    .from(materialClassesTable)
    .where(inArray(materialClassesTable.classId, classIds));
  const materialIds = Array.from(new Set(materialLinks.map((l) => l.materialId)));

  const materials = materialIds.length
    ? await db.select().from(materialsTable).where(inArray(materialsTable.id, materialIds))
    : [];
  // Solo le prove di queste classi: il materiale puo' essere usato anche altrove.
  const attempts = materialIds.length
    ? await db
        .select()
        .from(quizAttemptsTable)
        .where(and(inArray(quizAttemptsTable.materialId, materialIds), inArray(quizAttemptsTable.classId, classIds)))
        .orderBy(desc(quizAttemptsTable.createdAt))
        .limit(400)
    : [];
  const orals = materialIds.length
    ? await db
        .select()
        .from(oralSessionsTable)
        .where(and(inArray(oralSessionsTable.materialId, materialIds), inArray(oralSessionsTable.classId, classIds)))
    : [];
  const reviews = await db
    .select({ status: reviewItemsTable.status })
    .from(reviewItemsTable)
    .where(and(inArray(reviewItemsTable.materialId, materialIds), inArray(reviewItemsTable.studentId, students.map((s) => s.id))));

  const materialTitle = new Map(materials.map((m) => [m.id, m.title]));

  const lines: string[] = [];
  lines.push(`CLASSI (${classes.length}):`);
  for (const c of classes) {
    const roster = students.filter((s) => s.classId === c.id);
    lines.push(`- ${c.name} (${c.gradeLevel}): ${roster.length} studenti: ${roster.map((s) => names.codeFor(s.id)).join(", ") || "nessuno"}`);
  }

  lines.push(`\nMATERIALI (${materials.length}):`);
  for (const m of materials) {
    lines.push(`- [${m.id}] "${m.title}" (${m.subject}, ${m.gradeLevel})${m.curriculumTopic ? ` — tema: ${m.curriculumTopic}` : ""}`);
  }

  lines.push(`\nQUIZ SVOLTI (${attempts.length}, piu' recenti prima):`);
  for (const a of attempts.slice(0, 60)) {
    const code = codeOf(a);
    if (!code) continue;
    const wrongTopics = (a.gradedAnswers as GradedAnswerRecord[])
      .filter((g) => !g.correct && g.topic)
      .map((g) => g.topic);
    lines.push(
      `- ${code} | "${materialTitle.get(a.materialId) ?? a.materialId}" | ${a.score}/${a.total} | ${new Date(a.createdAt).toLocaleDateString("it-IT")}${wrongTopics.length ? ` | errori su: ${Array.from(new Set(wrongTopics)).join(", ")}` : ""}`,
    );
  }

  const doneOrals = orals.filter((o) => o.status === "completata");
  lines.push(`\nINTERROGAZIONI SIMULATE COMPLETATE (${doneOrals.length}):`);
  for (const o of doneOrals.slice(0, 30)) {
    const code = codeOf(o);
    if (!code) continue;
    // Conta solo il voto firmato: la proposta dell'assistente non e' una valutazione.
    const signed = o.validationStatus === "validata" && isGradeScale(o.gradeScale) ? `voto ${formatGrade(o.teacherGrade, o.gradeScale)}` : "da firmare";
    lines.push(`- ${code} | "${materialTitle.get(o.materialId) ?? o.materialId}" | ${signed}`);
  }

  const pendingReviews = reviews.filter((r) => r.status === "da_fare");
  lines.push(`\nRIPASSI IN SOSPESO: ${pendingReviews.length} (completati: ${reviews.length - pendingReviews.length})`);

  // Padronanza per obiettivo: solo conteggi, cosi' l'assistente puo' ragionare
  // su cosa riprendere senza ricevere il profilo dei singoli.
  lines.push(`\nPADRONANZA PER OBIETTIVO (dalle verifiche firmate):`);
  for (const c of classes) {
    const map = await buildClassMap(c);
    for (const subject of map.subjects) {
      const bySubject = subject === map.subject ? map : await buildClassMap(c, subject);
      for (const o of bySubject.objectives) {
        if (!o.assessed) continue;
        const top = o.commonErrors[0];
        lines.push(
          `- ${c.name} | ${subject} | ${o.title}: ${o.counts.acquisito} acquisito, ${o.counts.fragile} fragile, ${o.counts.mancante} mancante` +
            (top ? ` | errore piu' frequente: ${top.errorType} (${top.percent}% dei valutati)` : ""),
        );
      }
    }
  }

  return { snapshot: lines.join("\n"), names };
}

router.post("/assistant", requireTeacher, async (req, res): Promise<void> => {
  const parsed = AskSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  try {
    const { snapshot, names } = await buildClassSnapshot(req.teacher!.id);
    const answer = await askTeacherAssistant(
      snapshot,
      parsed.data.history.map((m) => ({ ...m, content: names.hide(m.content) })),
      names.hide(parsed.data.question),
    );
    res.json({ answer: names.reveal(answer) });
  } catch (err) {
    req.log.error({ err }, "Teacher assistant failed");
    res.status(500).json({ error: "L'assistente non e' riuscito a rispondere. Riprova." });
  }
});

export default router;
