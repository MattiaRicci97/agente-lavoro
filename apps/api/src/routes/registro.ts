import { todayInItaly } from "../lib/today";
import { Router, type IRouter } from "express";
import { eq, and, or, inArray, isNull, desc } from "drizzle-orm";
import { z } from "zod/v4";
import {
  db,
  classesTable,
  studentsTable,
  studentNotesTable,
  materialsTable,
  photoCorrectionsTable,
  oralSessionsTable,
  writtenExamsTable,
  writtenExamSubmissionsTable,
  quizAttemptsTable,
  classTeachersTable,
  teachersTable,
} from "@sillabo/db";
import { isCoordinator } from "../lib/classAccess";
import { requireTeacher } from "../middlewares/auth";
import { averageGrade, isGradeScale, LODE, type GradeScale } from "../lib/gradeScale";

const router: IRouter = Router();

const NoteSchema = z.object({
  body: z.string().trim().min(1).max(2000),
});

/**
 * Il registro del docente.
 *
 * Raccoglie in un posto solo le valutazioni che il docente ha firmato, sparse
 * fra compiti fotografati, interrogazioni ed elaborati scritti.
 *
 * Regola non negoziabile: nel registro entrano SOLO i voti validati dal
 * docente. Le proposte dell'assistente non fanno media, non compaiono nella
 * pagella e non finiscono nell'esportazione: finche' non c'e' la firma, per
 * il registro quel voto non esiste.
 *
 * I quiz restano fuori dai voti: sono esercitazione autonoma dello studente,
 * non una prova. Vengono mostrati a parte, come indicazione di impegno.
 */

/** La classe dev'essere del docente che chiede. */
async function ownedClass(teacherId: number, classId: number) {
  const [cls] = await db
    .select({
      id: classesTable.id,
      name: classesTable.name,
      gradeLevel: classesTable.gradeLevel,
    })
    .from(classesTable)
    .innerJoin(classTeachersTable, eq(classTeachersTable.classId, classesTable.id))
    .where(and(eq(classesTable.id, classId), eq(classTeachersTable.teacherId, teacherId)));
  return cls ?? null;
}

/** Lo studente dev'essere in una classe del docente. */
async function ownedStudent(teacherId: number, studentId: number) {
  const [row] = await db
    .select({
      id: studentsTable.id,
      name: studentsTable.name,
      besDsa: studentsTable.besDsa,
      authUserId: studentsTable.authUserId,
      classId: studentsTable.classId,
      className: classesTable.name,
      gradeLevel: classesTable.gradeLevel,
    })
    .from(studentsTable)
    .innerJoin(classesTable, eq(classesTable.id, studentsTable.classId))
    .innerJoin(classTeachersTable, eq(classTeachersTable.classId, classesTable.id))
    .where(and(eq(studentsTable.id, studentId), eq(classTeachersTable.teacherId, teacherId)));
  return row ?? null;
}

export interface RegistroEntry {
  kind: "compito" | "interrogazione" | "elaborato";
  id: number;
  date: string;
  subject: string;
  title: string;
  grade: number | null;
  feedback: string | null;
  /** Chi ha firmato: nel consiglio di classe i voti sono di piu' colleghi. */
  signedBy: string | null;
  /** "decimi" | "trentesimi" | "centesimi": la scala del voto. */
  gradeScale: string;
}

/**
 * I voti che possono fare media insieme: quelli nella scala piu' recente. Se
 * l'istituto e' passato dai decimi ai centesimi, un 7 e un 70 non si sommano.
 */
export function comparable(entries: RegistroEntry[]): RegistroEntry[] {
  const graded = entries.filter((e) => e.grade !== null);
  const scale = graded[0]?.gradeScale;
  return graded.filter((e) => e.gradeScale === scale);
}

/** La scala della media (e dei voti piu' recenti). */
export function scaleOf(entries: RegistroEntry[]): GradeScale {
  const scale = comparable(entries)[0]?.gradeScale;
  return isGradeScale(scale) ? scale : "decimi";
}

/** Media dei voti firmati, arrotondata a un decimale. */
export function average(entries: RegistroEntry[]): number | null {
  return averageGrade(comparable(entries).map((e) => e.grade), scaleOf(entries));
}

/**
 * Le prove firmate di un'intera classe, raccolte per studente.
 *
 * Farlo studente per studente significava tre query a testa: con 25 alunni
 * erano 75 viaggi verso il database, e il registro impiegava secondi ad aprirsi.
 * Qui si legge tutto in tre query e si raggruppa in memoria.
 */
export async function signedEntriesByStudent(
  roster: Array<{ id: number; name: string; authUserId: string | null; classId: number }>,
): Promise<Map<number, RegistroEntry[]>> {
  const result = new Map<number, RegistroEntry[]>(roster.map((s) => [s.id, []]));
  if (!roster.length) return result;

  const classIds = Array.from(new Set(roster.map((s) => s.classId)));
  const userIds = roster.map((s) => s.authUserId).filter((x): x is string => !!x);
  const names = roster.map((s) => s.name);

  /** A chi appartiene una prova: prima l'utente, poi il nome dentro la classe. */
  const byUser = new Map(roster.filter((s) => s.authUserId).map((s) => [s.authUserId!, s.id]));
  const byUserAndClass = new Map(roster.filter((s) => s.authUserId).map((s) => [`${s.classId}|${s.authUserId}`, s.id]));
  const byNameAndClass = new Map(roster.map((s) => [`${s.classId}|${s.name}`, s.id]));
  const owner = (authUserId: string | null, name: string, classId: number | null): number | null => {
    if (authUserId) {
      // Chi segue piu' corsi ha voti in ciascuno: qui entrano solo quelli presi
      // in questa classe. Senza classe (prove vecchie) vale la persona.
      const byId = classId !== null ? byUserAndClass.get(`${classId}|${authUserId}`) : byUser.get(authUserId);
      if (byId !== undefined) return byId;
    }
    return byNameAndClass.get(`${classId}|${name}`) ?? null;
  };

  // Un solo filtro per tabella: o l'utente e' fra i nostri, o lo e' il nome
  // dentro una delle classi in esame (per le righe piu' vecchie senza utente).
  const scope = (userCol: any, nameCol: any, classCol: any) =>
    userIds.length
      ? or(inArray(userCol, userIds), and(inArray(nameCol, names), inArray(classCol, classIds)))!
      : and(inArray(nameCol, names), inArray(classCol, classIds))!;

  const push = (studentId: number | null, entry: RegistroEntry) => {
    if (studentId === null) return;
    result.get(studentId)?.push(entry);
  };

  const iso = (d: Date | null, fallback: Date) => (d ?? fallback).toISOString();

  const photos = await db
    .select({
      id: photoCorrectionsTable.id,
      authUserId: photoCorrectionsTable.authUserId,
      studentName: photoCorrectionsTable.studentName,
      classId: photoCorrectionsTable.classId,
      date: photoCorrectionsTable.validatedAt,
      created: photoCorrectionsTable.createdAt,
      subject: photoCorrectionsTable.subject,
      title: photoCorrectionsTable.assignmentPrompt,
      grade: photoCorrectionsTable.teacherGrade,
      gradeScale: photoCorrectionsTable.gradeScale,
      feedback: photoCorrectionsTable.teacherFeedback,
      signedBy: teachersTable.name,
    })
    .from(photoCorrectionsTable)
    .leftJoin(teachersTable, eq(teachersTable.id, photoCorrectionsTable.validatedByTeacherId))
    .where(
      and(
        eq(photoCorrectionsTable.validationStatus, "validata"),
        scope(
          photoCorrectionsTable.authUserId,
          photoCorrectionsTable.studentName,
          photoCorrectionsTable.classId,
        ),
      ),
    );

  for (const p of photos) {
    push(owner(p.authUserId, p.studentName, p.classId), {
      kind: "compito",
      id: p.id,
      date: iso(p.date, p.created),
      subject: p.subject,
      title: p.title?.slice(0, 120) || "Compito fotografato",
      grade: p.grade,
      feedback: p.feedback,
      signedBy: p.signedBy,
      gradeScale: p.gradeScale,
    });
  }

  const orals = await db
    .select({
      id: oralSessionsTable.id,
      authUserId: oralSessionsTable.authUserId,
      studentName: oralSessionsTable.studentName,
      classId: oralSessionsTable.classId,
      date: oralSessionsTable.validatedAt,
      created: oralSessionsTable.createdAt,
      subject: materialsTable.subject,
      title: materialsTable.title,
      grade: oralSessionsTable.teacherGrade,
      gradeScale: oralSessionsTable.gradeScale,
      feedback: oralSessionsTable.teacherFeedback,
      signedBy: teachersTable.name,
    })
    .from(oralSessionsTable)
    .innerJoin(materialsTable, eq(materialsTable.id, oralSessionsTable.materialId))
    .leftJoin(teachersTable, eq(teachersTable.id, oralSessionsTable.validatedByTeacherId))
    .where(
      and(
        eq(oralSessionsTable.validationStatus, "validata"),
        scope(oralSessionsTable.authUserId, oralSessionsTable.studentName, oralSessionsTable.classId),
      ),
    );

  for (const o of orals) {
    push(owner(o.authUserId, o.studentName, o.classId), {
      kind: "interrogazione",
      id: o.id,
      date: iso(o.date, o.created),
      subject: o.subject,
      title: o.title,
      grade: o.grade,
      feedback: o.feedback,
      signedBy: o.signedBy,
      gradeScale: o.gradeScale,
    });
  }

  const writtens = await db
    .select({
      id: writtenExamSubmissionsTable.id,
      authUserId: writtenExamSubmissionsTable.authUserId,
      studentName: writtenExamSubmissionsTable.studentName,
      classId: writtenExamSubmissionsTable.classId,
      date: writtenExamSubmissionsTable.validatedAt,
      created: writtenExamSubmissionsTable.createdAt,
      subject: materialsTable.subject,
      title: materialsTable.title,
      examType: writtenExamsTable.examType,
      grade: writtenExamSubmissionsTable.teacherGrade,
      gradeScale: writtenExamSubmissionsTable.gradeScale,
      feedback: writtenExamSubmissionsTable.teacherFeedback,
      signedBy: teachersTable.name,
    })
    .from(writtenExamSubmissionsTable)
    .innerJoin(writtenExamsTable, eq(writtenExamsTable.id, writtenExamSubmissionsTable.examId))
    .innerJoin(materialsTable, eq(materialsTable.id, writtenExamsTable.materialId))
    .leftJoin(teachersTable, eq(teachersTable.id, writtenExamSubmissionsTable.validatedByTeacherId))
    .where(
      and(
        eq(writtenExamSubmissionsTable.validationStatus, "validata"),
        scope(
          writtenExamSubmissionsTable.authUserId,
          writtenExamSubmissionsTable.studentName,
          writtenExamSubmissionsTable.classId,
        ),
      ),
    );

  for (const w of writtens) {
    push(owner(w.authUserId, w.studentName, w.classId), {
      kind: "elaborato",
      id: w.id,
      date: iso(w.date, w.created),
      subject: w.subject,
      title: `${w.examType} — ${w.title}`,
      grade: w.grade,
      feedback: w.feedback,
      signedBy: w.signedBy,
      gradeScale: w.gradeScale,
    });
  }

  for (const list of result.values()) list.sort((a, b) => b.date.localeCompare(a.date));
  return result;
}

/** Il registro di una classe: una riga per studente. */
router.get("/classes/:id/registro", requireTeacher, async (req, res): Promise<void> => {
  const classId = Number(req.params.id);
  if (!Number.isInteger(classId)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }

  const cls = await ownedClass(req.teacher!.id, classId);
  if (!cls) {
    res.status(404).json({ error: "Classe non trovata" });
    return;
  }

  const roster = await db
    .select()
    .from(studentsTable)
    .where(eq(studentsTable.classId, classId))
    .orderBy(studentsTable.name);

  const entriesByStudent = await signedEntriesByStudent(roster);
  const rows = roster.map((s) => {
    const entries = entriesByStudent.get(s.id) ?? [];
    return {
      studentId: s.id,
      name: s.name,
      besDsa: s.besDsa,
      average: average(entries),
      gradeScale: scaleOf(entries),
      gradesCount: entries.filter((e) => e.grade !== null).length,
      lastDate: entries[0]?.date ?? null,
    };
  });

  res.json({
    class: { id: cls.id, name: cls.name, gradeLevel: cls.gradeLevel },
    students: rows,
  });
});

/** Il quadro completo di uno studente. */
router.get("/students/:id/registro", requireTeacher, async (req, res): Promise<void> => {
  const studentId = Number(req.params.id);
  if (!Number.isInteger(studentId)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }

  const student = await ownedStudent(req.teacher!.id, studentId);
  if (!student) {
    res.status(404).json({ error: "Studente non trovato" });
    return;
  }

  const entries = (await signedEntriesByStudent([student])).get(student.id) ?? [];

  // I quiz sono esercitazione, non valutazione: restano contati a parte. Come per
  // i voti, contano quelli di questa classe; senza classe (prove vecchie) vale la
  // persona.
  const attempts = await db
    .select({
      id: quizAttemptsTable.id,
      score: quizAttemptsTable.score,
      total: quizAttemptsTable.total,
      createdAt: quizAttemptsTable.createdAt,
    })
    .from(quizAttemptsTable)
    .where(
      student.authUserId
        ? or(
            and(
              eq(quizAttemptsTable.authUserId, student.authUserId),
              or(eq(quizAttemptsTable.classId, student.classId), isNull(quizAttemptsTable.classId)),
            ),
            and(
              eq(quizAttemptsTable.studentName, student.name),
              eq(quizAttemptsTable.classId, student.classId),
            ),
          )
        : and(
            eq(quizAttemptsTable.studentName, student.name),
            eq(quizAttemptsTable.classId, student.classId),
          ),
    )
    .orderBy(desc(quizAttemptsTable.createdAt))
    .limit(50);

  const answered = attempts.reduce((s, a) => s + a.total, 0);
  const correct = attempts.reduce((s, a) => s + a.score, 0);

  const notes = await db
    .select()
    .from(studentNotesTable)
    .where(
      and(eq(studentNotesTable.studentId, studentId), eq(studentNotesTable.teacherId, req.teacher!.id)),
    )
    .orderBy(desc(studentNotesTable.createdAt));

  res.json({
    student: {
      id: student.id,
      name: student.name,
      besDsa: student.besDsa,
      className: student.className,
      gradeLevel: student.gradeLevel,
    },
    canRemove: await isCoordinator(req.teacher!.id, student.classId),
    average: average(entries),
    gradeScale: scaleOf(entries),
    entries,
    practice: {
      attempts: attempts.length,
      accuracyPercent: answered ? Math.round((correct / answered) * 1000) / 10 : null,
      lastAt: attempts[0]?.createdAt ?? null,
    },
    notes,
  });
});

/** Osservazione privata del docente su uno studente. */
router.post("/students/:id/notes", requireTeacher, async (req, res): Promise<void> => {
  const studentId = Number(req.params.id);
  if (!Number.isInteger(studentId)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }
  const parsed = NoteSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  if (!(await ownedStudent(req.teacher!.id, studentId))) {
    res.status(404).json({ error: "Studente non trovato" });
    return;
  }

  const [created] = await db
    .insert(studentNotesTable)
    .values({ studentId, teacherId: req.teacher!.id, body: parsed.data.body })
    .returning();

  res.status(201).json(created);
});

router.delete("/student-notes/:id", requireTeacher, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }

  // Ognuno cancella solo le proprie osservazioni.
  const [note] = await db
    .select()
    .from(studentNotesTable)
    .where(and(eq(studentNotesTable.id, id), eq(studentNotesTable.teacherId, req.teacher!.id)));
  if (!note) {
    res.status(404).json({ error: "Nota non trovata" });
    return;
  }

  await db.delete(studentNotesTable).where(eq(studentNotesTable.id, id));
  res.status(204).end();
});

/** Cella CSV: virgolette raddoppiate, campo sempre quotato. */
function csvCell(value: string | number | null): string {
  let s = value === null ? "" : String(value);
  // Un testo che comincia cosi' Excel lo eseguirebbe come formula.
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Esportazione per il registro elettronico della scuola.
 *
 * Il punto e' non far ricopiare a mano voti che il docente ha gia' dato:
 * una riga per prova, con data, studente, tipo, materia e voto.
 */
router.get("/classes/:id/registro/export", requireTeacher, async (req, res): Promise<void> => {
  const classId = Number(req.params.id);
  if (!Number.isInteger(classId)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }

  const cls = await ownedClass(req.teacher!.id, classId);
  if (!cls) {
    res.status(404).json({ error: "Classe non trovata" });
    return;
  }

  const roster = await db
    .select()
    .from(studentsTable)
    .where(eq(studentsTable.classId, classId))
    .orderBy(studentsTable.name);

  const entriesByStudent = await signedEntriesByStudent(roster);
  const lines = ["Studente;Data;Tipo;Materia;Prova;Voto;Scala;Firmato da"];
  for (const s of roster) {
    for (const e of (entriesByStudent.get(s.id) ?? []).filter((x) => x.grade !== null)) {
      lines.push(
        [
          csvCell(s.name),
          csvCell(todayInItaly(new Date(e.date))),
          csvCell(e.kind),
          csvCell(e.subject),
          csvCell(e.title),
          csvCell(e.gradeScale === "trentesimi" && e.grade === LODE ? "30 e lode" : e.grade),
          csvCell(e.gradeScale),
          csvCell(e.signedBy),
        ].join(";"),
      );
    }
  }

  const fileName = `registro-${cls.name.replace(/\W+/g, "-").toLowerCase()}.csv`;
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="${fileName}"`);
  // BOM: senza, Excel in italiano sbaglia gli accenti.
  res.send("\uFEFF" + lines.join("\r\n"));
});

export default router;
