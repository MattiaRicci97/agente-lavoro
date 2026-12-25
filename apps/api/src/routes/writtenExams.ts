import { isOwnUpload } from "../lib/storage";
import { isUniqueViolation } from "../lib/dbErrors";
import { Router, type IRouter, type Request, type Response } from "express";
import { eq, desc, and, inArray, count } from "drizzle-orm";
import { z } from "zod/v4";
import {
  db,
  materialsTable,
  writtenExamsTable,
  writtenExamSubmissionsTable,
  teachersTable,
  materialClassesTable,
} from "@sillabo/db";
import { GenerateWrittenExamParams } from "@sillabo/api-zod";
import { generateWrittenExamPrompt, gradeWrittenExam, generateRubric } from "../lib/ai";
import {
  EXAM_TYPES,
  EXAM_TYPE_NAMES,
  isMaturitaSimulation,
  isSpokenAssignment,
  MAX_AUDIO_SECONDS,
  PRIMA_PROVA_RUBRICS,
  SPOKEN_ANSWER_PLACEHOLDER,
} from "../lib/examTypes";
import { parseRubric, parseRubricScores, weightedGrade, RubricError } from "../lib/rubric";
import { requireAuth, requireTeacher } from "../middlewares/auth";
import { chooseCourse, enrolmentsForMaterial, type Enrolment } from "../lib/deliveryCourse";
import { teacherCanManageMaterial } from "../lib/materialAccess";
import { teacherClassIds } from "../lib/classAccess";
import { announceToClasses } from "../lib/classFeed";
import { dropEvidenceForSources } from "../lib/mastery";
import { recoveryRecipientIds, recoveryObjectiveIds } from "../lib/recovery";
import {
  candidateObjectivesForStudentWork,
  toCandidates,
  storeDiagnosis,
  diagnosisForSources,
  deleteDiagnosisForSources,
} from "../lib/diagnosis";
import { scaleForClass } from "../lib/gradeScale";

const router: IRouter = Router();

const AssignSchema = z.object({
  examType: z.enum(EXAM_TYPES),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  instructions: z.string().trim().max(1000).nullable().optional(),
});

const SubmitSchema = z.object({
  studentAnswer: z.string().trim().max(20000).default(""),
  /** Solo per le esposizioni a voce: il file caricato dallo studente. */
  audioObjectPath: z.string().max(400).optional(),
  audioSeconds: z.number().int().min(1).max(MAX_AUDIO_SECONDS + 5).optional(),
});

const RubricBody = z.object({
  criteria: z.array(z.unknown()).max(12),
  /** true = il docente la approva: da qui la vedono gli studenti. */
  approved: z.boolean().default(false),
});

/** La griglia come la vede il docente (anche in bozza). */
function teacherRubric(exam: typeof writtenExamsTable.$inferSelect) {
  return { rubric: exam.rubric ?? null, rubricStatus: exam.rubric ? exam.rubricStatus : null };
}

/** La griglia in vigore: solo quella approvata dal docente. */
function approvedRubric(exam: typeof writtenExamsTable.$inferSelect) {
  return exam.rubric && exam.rubricStatus === "approvata" ? exam.rubric : null;
}

/**
 * Il compito su cui il docente puo' ancora cambiare la griglia: suo, e senza
 * consegne (cambiarla dopo renderebbe diverse le correzioni dei compagni).
 */
async function examWithEditableRubric(
  req: Request,
  res: Response,
  lockedMessage = "Ci sono gia' consegne: la griglia non si puo' piu' cambiare.",
) {
  const id = Number(req.params.id);
  const [exam] = Number.isInteger(id) ? await db.select().from(writtenExamsTable).where(eq(writtenExamsTable.id, id)) : [];
  if (!exam || !(await teacherCanManageMaterial(req.teacher!.id, exam.materialId))) {
    res.status(404).json({ error: "Compito non trovato" });
    return null;
  }
  const [{ submissions }] = await db
    .select({ submissions: count() })
    .from(writtenExamSubmissionsTable)
    .where(eq(writtenExamSubmissionsTable.examId, exam.id));
  if (submissions > 0) {
    res.status(409).json({ error: lockedMessage });
    return null;
  }
  return exam;
}

/**
 * Fra le iscrizioni dello studente, quelle per cui il compito vale. Una verifica
 * di riscontro appartiene al corso di quel recupero, e solo a chi l'ha ricevuto.
 */
async function enrolmentsForExam(exam: typeof writtenExamsTable.$inferSelect, enrolments: Enrolment[]): Promise<Enrolment[]> {
  if (exam.recoverySetId === null) return enrolments;
  const recipients = await recoveryRecipientIds(exam.recoverySetId);
  return enrolments.filter((e) => recipients.includes(e.id));
}

/** Traccia del compito, senza i dati di consegna di nessuno. */
function assignmentView(exam: typeof writtenExamsTable.$inferSelect) {
  return {
    id: exam.id,
    materialId: exam.materialId,
    examType: exam.examType,
    prompt: exam.prompt,
    dueDate: exam.dueDate,
    instructions: exam.instructions,
    createdAt: exam.createdAt,
  };
}

/**
 * Compiti assegnati su questo materiale.
 *
 * Il docente vede quanti studenti hanno consegnato; lo studente vede solo
 * la propria consegna, e il voto solo dopo il visto del docente.
 */
router.get("/materials/:id/written-exams", requireAuth, async (req, res): Promise<void> => {
  const materialId = Number(req.params.id);
  if (!Number.isInteger(materialId)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }

  const exams = await db
    .select()
    .from(writtenExamsTable)
    .where(eq(writtenExamsTable.materialId, materialId))
    .orderBy(desc(writtenExamsTable.createdAt));

  if (!exams.length) {
    res.json([]);
    return;
  }
  const examIds = exams.map((e) => e.id);

  const [teacher] = await db
    .select({ id: teachersTable.id })
    .from(teachersTable)
    .where(eq(teachersTable.authUserId, req.authUserId!));

  if (teacher) {
    if (!(await teacherCanManageMaterial(teacher.id, materialId))) {
      res.status(404).json({ error: "Materiale non trovato" });
      return;
    }

    // Ogni docente conta le consegne arrivate alle sue classi. Le altre, anche
    // senza classe, non sono sue ma tengono comunque bloccata la traccia.
    const mine = new Set(await teacherClassIds(teacher.id));
    const submissions = await db
      .select({
        examId: writtenExamSubmissionsTable.examId,
        classId: writtenExamSubmissionsTable.classId,
        status: writtenExamSubmissionsTable.validationStatus,
      })
      .from(writtenExamSubmissionsTable)
      .where(inArray(writtenExamSubmissionsTable.examId, examIds));
    const countsFor = (examId: number) => {
      const all = submissions.filter((s) => s.examId === examId);
      const own = all.filter((s) => s.classId !== null && mine.has(s.classId));
      return {
        submissionsCount: own.length,
        toValidateCount: own.filter((s) => s.status !== "validata").length,
        otherSubmissionsCount: all.length - own.length,
      };
    };

    res.json(
      exams.map((e) => ({
        ...assignmentView(e),
        ...teacherRubric(e),
        ...countsFor(e.id),
      })),
    );
    return;
  }

  // Studente: deve appartenere a una classe con accesso al materiale.
  const enrolments = await enrolmentsForMaterial(req.authUserId!, materialId);
  if (!enrolments.length) {
    res.json([]);
    return;
  }

  const visibleExams = [];
  const classIdsByExam = new Map<number, number[]>();
  for (const e of exams) {
    const options = await enrolmentsForExam(e, enrolments);
    if (!options.length) continue;
    visibleExams.push(e);
    classIdsByExam.set(e.id, options.map((o) => o.classId));
  }

  const mine = await db
    .select()
    .from(writtenExamSubmissionsTable)
    .where(
      and(
        inArray(writtenExamSubmissionsTable.examId, examIds),
        eq(writtenExamSubmissionsTable.authUserId, req.authUserId!),
      ),
    );
  const mineByExam = new Map(mine.map((s) => [s.examId, s]));
  // La diagnosi segue il voto: prima della firma non c'e'.
  const diagnosis = await diagnosisForSources(
    "scritto",
    mine.filter((s) => s.validationStatus === "validata").map((s) => s.id),
    { onlyValidated: true },
  );

  res.json(
    visibleExams.map((e) => {
      const sub = mineByExam.get(e.id);
      return {
        ...assignmentView(e),
        // Lo studente conosce i criteri prima di svolgere il compito.
        rubric: approvedRubric(e),
        isFollowup: e.recoverySetId !== null,
        /** I corsi dello studente a cui puo' consegnarlo: se sono piu' d'uno, sceglie. */
        classIds: classIdsByExam.get(e.id) ?? [],
        mySubmission: sub
          ? {
              id: sub.id,
              answer: sub.answer,
              audioObjectPath: sub.audioObjectPath,
              audioSeconds: sub.audioSeconds,
              // La correzione preparata da un tutor, per lo studente, e' ancora in corso.
              status: sub.validationStatus === "da_confermare" ? "da_validare" : sub.validationStatus,
              gradeScale: sub.gradeScale,
              // Prima del visto lo studente non riceve nessun voto.
              grade: sub.validationStatus === "validata" ? sub.teacherGrade : null,
              feedback: sub.validationStatus === "validata" ? sub.teacherFeedback : null,
              rubricScores: sub.validationStatus === "validata" ? (sub.teacherRubricScores ?? []) : [],
              diagnosis: (diagnosis.get(sub.id) ?? []).map((d) => ({
                exercise: d.exercise,
                objective: d.teacher?.objective ?? null,
                outcome: d.teacher?.outcome ?? d.ai.outcome,
                errorType: d.teacher?.errorType ?? null,
                evidence: d.ai.evidence,
              })),
              createdAt: sub.createdAt,
            }
          : null,
      };
    }),
  );
});

/** Il docente assegna un compito: l'AI scrive la traccia, lui la pubblica. */
router.post("/materials/:id/written-exams", requireTeacher, async (req, res): Promise<void> => {
  const params = GenerateWrittenExamParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = AssignSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  if (!(await teacherCanManageMaterial(req.teacher!.id, params.data.id))) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  const [material] = await db.select().from(materialsTable).where(eq(materialsTable.id, params.data.id));
  if (!material) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  req.log.info({ materialId: material.id, examType: parsed.data.examType }, "Generating written exam");

  const { prompt } = await generateWrittenExamPrompt(
    parsed.data.examType,
    material.title,
    material.subject,
    material.gradeLevel,
    material.content,
  );

  const [exam] = await db
    .insert(writtenExamsTable)
    .values({
      materialId: material.id,
      examType: parsed.data.examType,
      prompt,
      assignedByTeacherId: req.teacher!.id,
      dueDate: parsed.data.dueDate ?? null,
      instructions: parsed.data.instructions ?? null,
      status: "assegnato",
      // Una simulazione nasce con la griglia ministeriale gia' in vigore: non
      // e' una proposta dell'assistente. Il docente puo' ritoccarla fino alla prima consegna.
      ...(isMaturitaSimulation(parsed.data.examType)
        ? { rubric: PRIMA_PROVA_RUBRICS[parsed.data.examType], rubricStatus: "approvata" }
        : {}),
    })
    .returning();

  // Il compito assegnato compare sulla bacheca delle classi collegate.
  const linked = await db
    .select({ classId: materialClassesTable.classId })
    .from(materialClassesTable)
    .where(eq(materialClassesTable.materialId, material.id));
  await announceToClasses({
    classIds: linked.map((l) => l.classId),
    teacherId: req.teacher!.id,
    authorName: req.teacher!.name,
    kind: "compito",
    title: `Compito assegnato: ${EXAM_TYPE_NAMES[parsed.data.examType].toLowerCase()} su ${material.title}`,
    body: [
      parsed.data.instructions ?? "",
      parsed.data.dueDate
        ? `Consegna entro il ${new Date(`${parsed.data.dueDate}T00:00:00`).toLocaleDateString("it-IT")}.`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
    materialId: material.id,
    writtenExamId: exam.id,
  });

  res.status(201).json({ ...assignmentView(exam), ...teacherRubric(exam), submissionsCount: 0, toValidateCount: 0, otherSubmissionsCount: 0 });
});

/**
 * Il docente corregge la traccia scritta dall'assistente. Solo finche' nessuno
 * ha consegnato: dopo, cambierebbe il compito sotto i piedi di chi l'ha svolto.
 */
router.put("/written-exams/:id/prompt", requireTeacher, async (req, res): Promise<void> => {
  const exam = await examWithEditableRubric(req, res, "Ci sono gia' consegne: la traccia non si puo' piu' cambiare.");
  if (!exam) return;
  const parsed = z.object({ prompt: z.string().trim().min(20).max(12000) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "La traccia deve avere tra 20 e 12000 caratteri." });
    return;
  }
  const [updated] = await db
    .update(writtenExamsTable)
    .set({ prompt: parsed.data.prompt })
    .where(eq(writtenExamsTable.id, exam.id))
    .returning();
  res.json({ id: updated.id, prompt: updated.prompt });
});

/** L'assistente propone una griglia: resta in bozza finche' il docente non la approva. */
router.post("/written-exams/:id/rubric-draft", requireTeacher, async (req, res): Promise<void> => {
  const exam = await examWithEditableRubric(req, res);
  if (!exam) return;
  const [material] = await db.select().from(materialsTable).where(eq(materialsTable.id, exam.materialId));
  try {
    const rubric = parseRubric(
      await generateRubric({
        examType: exam.examType,
        subject: material?.subject ?? "",
        gradeLevel: material?.gradeLevel ?? "",
        prompt: exam.prompt,
      }),
    );
    const [updated] = await db
      .update(writtenExamsTable)
      .set({ rubric, rubricStatus: "bozza" })
      .where(eq(writtenExamsTable.id, exam.id))
      .returning();
    res.json(teacherRubric(updated));
  } catch (err) {
    req.log.error({ err }, "Generazione griglia fallita");
    res.status(502).json({ error: "L'assistente non e' riuscito a proporre una griglia. Riprova, o scrivila tu." });
  }
});

/** Il docente salva la sua griglia, e se vuole la approva. */
router.put("/written-exams/:id/rubric", requireTeacher, async (req, res): Promise<void> => {
  // Prima si controlla che il compito sia suo: un estraneo non deve capire
  // nemmeno se la sua richiesta era ben formata.
  const exam = await examWithEditableRubric(req, res);
  if (!exam) return;
  const parsed = RubricBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  let rubric;
  try {
    rubric = parseRubric(parsed.data.criteria);
  } catch (err) {
    if (!(err instanceof RubricError)) throw err;
    res.status(400).json({ error: err.message });
    return;
  }
  const [updated] = await db
    .update(writtenExamsTable)
    .set({ rubric, rubricStatus: parsed.data.approved ? "approvata" : "bozza" })
    .where(eq(writtenExamsTable.id, exam.id))
    .returning();
  res.json(teacherRubric(updated));
});

router.delete("/written-exams/:id/rubric", requireTeacher, async (req, res): Promise<void> => {
  const exam = await examWithEditableRubric(req, res);
  if (!exam) return;
  await db.update(writtenExamsTable).set({ rubric: null, rubricStatus: "bozza" }).where(eq(writtenExamsTable.id, exam.id));
  res.json({ rubric: null, rubricStatus: null });
});

/** Il docente ritira un compito assegnato (e le relative consegne). */
router.delete("/written-exams/:id", requireTeacher, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }

  const [exam] = await db.select().from(writtenExamsTable).where(eq(writtenExamsTable.id, id));
  if (!exam || !(await teacherCanManageMaterial(req.teacher!.id, exam.materialId))) {
    res.status(404).json({ error: "Compito non trovato" });
    return;
  }

  // Le diagnosi non hanno una chiave esterna verso le consegne (la sorgente e'
  // polimorfica): vanno tolte a mano prima che la cascata cancelli le consegne.
  const submissions = await db
    .select({ id: writtenExamSubmissionsTable.id })
    .from(writtenExamSubmissionsTable)
    .where(eq(writtenExamSubmissionsTable.examId, id));
  await deleteDiagnosisForSources("scritto", submissions.map((s) => s.id));
  await dropEvidenceForSources("scritto", submissions.map((s) => s.id));
  await db.delete(writtenExamsTable).where(eq(writtenExamsTable.id, id));
  res.status(204).end();
});

/** Due consegne nello stesso istante (doppio clic): la seconda non e' un guasto. */
function alreadySubmitted(err: unknown): [] {
  if (isUniqueViolation(err)) return [];
  throw err;
}

/**
 * Lo studente consegna il compito. L'assistente prepara una proposta di
 * valutazione che resta al docente: allo studente non arriva nessun voto
 * finche' non c'e' il visto.
 */
router.post("/written-exams/:id/submit", requireAuth, async (req, res): Promise<void> => {
  const examId = Number(req.params.id);
  if (!Number.isInteger(examId)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }

  const parsed = SubmitSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [exam] = await db.select().from(writtenExamsTable).where(eq(writtenExamsTable.id, examId));
  if (!exam) {
    res.status(404).json({ error: "Compito non trovato" });
    return;
  }

  const [material] = await db.select().from(materialsTable).where(eq(materialsTable.id, exam.materialId));
  if (!material) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  const enrolments = await enrolmentsForMaterial(req.authUserId!, material.id);
  if (!enrolments.length) {
    res.status(403).json({ error: "Non sei iscritto a una classe con accesso a questo materiale" });
    return;
  }

  const options = await enrolmentsForExam(exam, enrolments);
  if (!options.length) {
    res.status(404).json({ error: "Compito non trovato" });
    return;
  }

  // Una consegna per studente: il compito non si rifà.
  const [existing] = await db
    .select({ id: writtenExamSubmissionsTable.id })
    .from(writtenExamSubmissionsTable)
    .where(
      and(
        eq(writtenExamSubmissionsTable.examId, examId),
        eq(writtenExamSubmissionsTable.authUserId, req.authUserId!),
      ),
    );
  if (existing) {
    res.status(409).json({ error: "Hai già consegnato questo compito." });
    return;
  }
  const { student, error } = await chooseCourse(req, options);
  if (!student) {
    res.status(400).json({ error });
    return;
  }

  // Un'esposizione si consegna a voce; gli altri compiti per iscritto.
  const spoken = isSpokenAssignment(exam.examType);
  if (spoken && !parsed.data.audioObjectPath) {
    res.status(400).json({ error: "Registra la tua esposizione prima di consegnare." });
    return;
  }
  if (spoken && !isOwnUpload(req.authUserId!, parsed.data.audioObjectPath!)) {
    res.status(400).json({ error: "La registrazione non è valida: caricala di nuovo." });
    return;
  }
  if (!spoken && (parsed.data.audioObjectPath || !parsed.data.studentAnswer)) {
    res.status(400).json({ error: "Scrivi il tuo elaborato prima di consegnare." });
    return;
  }
  if (spoken) {
    // L'assistente non ascolta le registrazioni: nessuna proposta, nessuna
    // diagnosi. La valutazione e' tutta del docente, che ascolta.
    const [created] = await db
      .insert(writtenExamSubmissionsTable)
      .values({
        examId,
        authUserId: req.authUserId!,
        studentName: student.name,
        classId: student.classId,
        gradeScale: await scaleForClass(student.classId),
        answer: parsed.data.studentAnswer || SPOKEN_ANSWER_PLACEHOLDER,
        audioObjectPath: parsed.data.audioObjectPath!,
        audioSeconds: parsed.data.audioSeconds ?? null,
        aiGrade: null,
        aiFeedback: "",
      })
      .returning()
      .catch(alreadySubmitted);
    if (!created) {
      res.status(409).json({ error: "Hai già consegnato questo compito." });
      return;
    }
    res.status(201).json({
      id: created.id,
      examId: created.examId,
      answer: created.answer,
      audioObjectPath: created.audioObjectPath,
      status: created.validationStatus,
      grade: null,
      feedback: null,
      createdAt: created.createdAt,
    });
    return;
  }

  req.log.info({ examId }, "Grading written exam submission");

  const candidates = await candidateObjectivesForStudentWork({
    classId: student.classId,
    subject: material.subject,
    gradeLevel: material.gradeLevel,
    materialId: material.id,
    priorityObjectiveIds: exam.recoverySetId !== null ? await recoveryObjectiveIds(exam.recoverySetId) : undefined,
  });
  const rubric = approvedRubric(exam);
  // La proposta dell'assistente e' un aiuto al docente: se manca, il lavoro
  // dello studente si consegna lo stesso e il docente corregge da zero.
  let proposal: Awaited<ReturnType<typeof gradeWrittenExam>> | null = null;
  try {
    proposal = await gradeWrittenExam(
      exam.examType,
      exam.prompt,
      material.subject,
      parsed.data.studentAnswer,
      toCandidates(candidates),
      rubric ?? [],
    );
  } catch (err) {
    req.log.error({ err, examId }, "Correzione proposta non riuscita: la consegna si salva senza");
  }
  const aiRubricScores = rubric && proposal ? parseRubricScores(proposal.rubricScores, rubric) : null;

  const [created] = await db
    .insert(writtenExamSubmissionsTable)
    .values({
      examId,
      authUserId: req.authUserId!,
      studentName: student.name,
      classId: student.classId,
      gradeScale: await scaleForClass(student.classId),
      answer: parsed.data.studentAnswer,
      aiGrade: typeof proposal?.grade === "number" ? Math.round(proposal.grade) : null,
      aiFeedback: proposal?.feedback ?? "",
      aiRubricScores,
    })
    .returning()
    .catch(alreadySubmitted);
  if (!created) {
    res.status(409).json({ error: "Hai già consegnato questo compito." });
    return;
  }

  // La diagnosi e' un di piu' rispetto al voto: se manca, la consegna vale lo stesso.
  try {
    const stored = await storeDiagnosis({
      sourceKind: "scritto",
      sourceId: created.id,
      authUserId: req.authUserId!,
      classId: student.classId,
      items: proposal?.diagnosis ?? [],
      candidates,
    });
    if (!stored) req.log.warn({ submissionId: created.id }, "Nessuna diagnosi valida dal modello");
  } catch (err) {
    req.log.error({ err, submissionId: created.id }, "Diagnosi non salvata");
  }

  res.status(201).json({
    id: created.id,
    examId: created.examId,
    answer: created.answer,
    status: created.validationStatus,
    grade: null,
    feedback: null,
    createdAt: created.createdAt,
  });
});

export default router;
