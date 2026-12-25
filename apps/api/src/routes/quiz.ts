import { Router, type IRouter } from "express";
import { eq, inArray, desc, and, or, isNull } from "drizzle-orm";
import { z } from "zod/v4";
import { db, materialsTable, questionsTable, quizAttemptsTable, reviewItemsTable } from "@sillabo/db";
import type { GradedAnswerRecord } from "@sillabo/db";
import {
  ListQuizAttemptsParams,
  ListQuizAttemptsResponse,
  SubmitQuizAttemptParams,
  SubmitQuizAttemptBody,
  SubmitQuizAttemptResponse,
} from "@sillabo/api-zod";
import { todayInItaly, addDaysTo } from "../lib/today";
import { gradeQuizAnswer } from "../lib/ai";
import { requireAuth, findApprovedStudentForMaterial } from "../middlewares/auth";
import { chooseCourse, enrolmentsForMaterial } from "../lib/deliveryCourse";
import { teacherClassIds } from "../lib/classAccess";
import { teacherCanManageMaterial } from "../lib/materialAccess";
import { teachersTable, materialObjectivesTable } from "@sillabo/db";
import { recordEvidence } from "../lib/mastery";

const router: IRouter = Router();

router.get("/materials/:id/quiz-attempts", requireAuth, async (req, res): Promise<void> => {
  const params = ListQuizAttemptsParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  // Il docente che gestisce il materiale vede tutti i tentativi; lo studente
  // solo i propri. Chiunque altro non vede nulla.
  const [teacher] = await db
    .select({ id: teachersTable.id })
    .from(teachersTable)
    .where(eq(teachersTable.authUserId, req.authUserId!));
  let scope;
  if (teacher && (await teacherCanManageMaterial(teacher.id, params.data.id))) {
    const mine = await teacherClassIds(teacher.id);
    scope = and(
      eq(quizAttemptsTable.materialId, params.data.id),
      mine.length ? or(isNull(quizAttemptsTable.classId), inArray(quizAttemptsTable.classId, mine)) : isNull(quizAttemptsTable.classId),
    );
  } else {
    const student = await findApprovedStudentForMaterial(req.authUserId!, params.data.id);
    if (!student) {
      res.status(404).json({ error: "Materiale non trovato" });
      return;
    }
    scope = and(
      eq(quizAttemptsTable.materialId, params.data.id),
      eq(quizAttemptsTable.authUserId, req.authUserId!),
    );
  }

  const rows = await db
    .select()
    .from(quizAttemptsTable)
    .where(scope)
    .orderBy(desc(quizAttemptsTable.createdAt));

  res.json(ListQuizAttemptsResponse.parse(rows));
});

/**
 * Set di domande adattivo per lo studente autenticato: privilegia gli
 * argomenti dove ha sbagliato di piu' e calibra la difficolta' sul suo
 * rendimento complessivo passato su questo materiale.
 */
router.get("/materials/:id/quiz-set", requireAuth, async (req, res): Promise<void> => {
  const materialId = Number(req.params.id);
  if (!Number.isInteger(materialId)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }

  const student = await findApprovedStudentForMaterial(req.authUserId!, materialId);
  if (!student) {
    res.status(403).json({ error: "Non sei iscritto a una classe con accesso a questo materiale" });
    return;
  }

  // Solo le domande approvate dal docente arrivano allo studente.
  const allQuestions = await db
    .select()
    .from(questionsTable)
    .where(and(eq(questionsTable.materialId, materialId), eq(questionsTable.status, "approvata")));

  if (!allQuestions.length) {
    res.json({ questions: [], focusTopics: [], level: "medio" });
    return;
  }

  const pastAttempts = await db
    .select()
    .from(quizAttemptsTable)
    .where(and(eq(quizAttemptsTable.materialId, materialId), eq(quizAttemptsTable.authUserId, req.authUserId!)))
    .orderBy(desc(quizAttemptsTable.createdAt))
    .limit(10);

  // Accuratezza complessiva e per argomento sulle prove passate.
  const topicStats = new Map<string, { correct: number; total: number }>();
  let correct = 0;
  let total = 0;
  for (const attempt of pastAttempts) {
    for (const g of attempt.gradedAnswers as GradedAnswerRecord[]) {
      total += 1;
      if (g.correct) correct += 1;
      if (g.topic) {
        const s = topicStats.get(g.topic) ?? { correct: 0, total: 0 };
        s.total += 1;
        if (g.correct) s.correct += 1;
        topicStats.set(g.topic, s);
      }
    }
  }
  const accuracy = total > 0 ? correct / total : null;

  // Livello: prima volta -> mix; <50% -> consolidare; >80% -> sfida.
  const level: "facile" | "medio" | "difficile" =
    accuracy === null ? "medio" : accuracy < 0.5 ? "facile" : accuracy > 0.8 ? "difficile" : "medio";

  const weakTopics = Array.from(topicStats.entries())
    .filter(([, s]) => s.total > 0 && s.correct / s.total < 0.6)
    .sort((a, b) => a[1].correct / a[1].total - b[1].correct / b[1].total)
    .map(([topic]) => topic);

  const allowedDifficulties: string[] =
    level === "facile" ? ["facile", "medio"] : level === "difficile" ? ["medio", "difficile"] : ["facile", "medio", "difficile"];

  const TARGET = 8;
  const picked: typeof allQuestions = [];
  const pickedIds = new Set<number>();

  // 1. Priorita' agli argomenti deboli (fino a meta' del set).
  for (const topic of weakTopics) {
    for (const q of allQuestions) {
      if (picked.length >= Math.ceil(TARGET / 2)) break;
      if (q.topic === topic && !pickedIds.has(q.id) && allowedDifficulties.includes(q.difficulty)) {
        picked.push(q);
        pickedIds.add(q.id);
      }
    }
  }

  // 2. Riempi con domande alla difficolta' giusta, poi con qualsiasi altra.
  for (const pool of [
    allQuestions.filter((q) => allowedDifficulties.includes(q.difficulty)),
    allQuestions,
  ]) {
    for (const q of pool) {
      if (picked.length >= TARGET) break;
      if (!pickedIds.has(q.id)) {
        picked.push(q);
        pickedIds.add(q.id);
      }
    }
  }

  res.json({
    questions: picked.map((q) => ({
      id: q.id,
      question: q.question,
      topic: q.topic,
      difficulty: q.difficulty,
      // Solo gli aiuti che il docente ha approvato.
      hints: q.hintsStatus === "approvati" ? q.hints : [],
    })),
    focusTopics: weakTopics.slice(0, 3),
    level,
  });
});

router.post("/materials/:id/quiz-attempts", requireAuth, async (req, res): Promise<void> => {
  const params = SubmitQuizAttemptParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = SubmitQuizAttemptBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [material] = await db
    .select()
    .from(materialsTable)
    .where(eq(materialsTable.id, params.data.id));

  if (!material) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  const enrolments = await enrolmentsForMaterial(req.authUserId!, material.id);
  if (!enrolments.length) {
    res.status(403).json({ error: "Non sei iscritto a una classe con accesso a questo materiale" });
    return;
  }
  const { student, error } = await chooseCourse(req, enrolments);
  if (!student) {
    res.status(400).json({ error });
    return;
  }
  parsed.data.studentName = student.name;

  const questionIds = parsed.data.answers.map((a) => a.questionId);
  const questions = questionIds.length
    ? await db
        .select()
        .from(questionsTable)
        .where(
          and(
            inArray(questionsTable.id, questionIds),
            eq(questionsTable.materialId, material.id),
            eq(questionsTable.status, "approvata"),
          ),
        )
    : [];
  const questionsById = new Map(questions.map((q) => [q.id, q]));

  req.log.info({ materialId: material.id, count: parsed.data.answers.length }, "Grading quiz attempt");

  const gradedAnswers: GradedAnswerRecord[] = await Promise.all(
    parsed.data.answers.map(async (answer) => {
      const question = questionsById.get(answer.questionId);
      if (!question) {
        return {
          questionId: answer.questionId,
          question: "Domanda non trovata",
          topic: "",
          answerText: answer.answerText,
          correct: false,
          feedback: "Questa domanda non e' piu' disponibile.",
        };
      }

      const result = await gradeQuizAnswer(question.question, question.answer, answer.answerText);

      return {
        questionId: question.id,
        question: question.question,
        topic: question.topic,
        answerText: answer.answerText,
        correct: result.correct,
        feedback: result.feedback,
      };
    }),
  );

  const score = gradedAnswers.filter((a) => a.correct).length;

  // Durata sessione (facoltativa: non fa parte dello schema generato).
  const durationParse = z
    .object({ durationSeconds: z.number().int().positive().max(4 * 3600).optional() })
    .safeParse(req.body);
  const durationSeconds = durationParse.success ? (durationParse.data.durationSeconds ?? null) : null;

  const [attempt] = await db
    .insert(quizAttemptsTable)
    .values({
      materialId: material.id,
      authUserId: req.authUserId!,
      classId: student.classId,
      studentName: parsed.data.studentName,
      score,
      total: gradedAnswers.length,
      gradedAnswers,
      durationSeconds,
    })
    .returning();

  // Pratica: aggiorna il profilo di padronanza, non crea voti. L'obiettivo e'
  // quello della domanda o, se il materiale ne copre uno solo, quello.
  try {
    const linked = await db
      .select({ objectiveId: materialObjectivesTable.objectiveId })
      .from(materialObjectivesTable)
      .where(eq(materialObjectivesTable.materialId, material.id));
    const fallback = linked.length === 1 ? linked[0].objectiveId : null;
    await recordEvidence(
      gradedAnswers.flatMap((a) => {
        const objectiveId = questionsById.get(a.questionId)?.objectiveId ?? fallback;
        return objectiveId
          ? [{
              studentId: student.id,
              objectiveId,
              source: "pratica" as const,
              outcome: a.correct ? ("corretto" as const) : ("errato" as const),
              sourceKind: "quiz",
              sourceId: attempt.id,
            }]
          : [];
      }),
    );
  } catch (err) {
    req.log.error({ err }, "Profilo di padronanza non aggiornato dopo il quiz");
  }

  const missedTopics = Array.from(
    new Set(gradedAnswers.filter((a) => !a.correct && a.topic).map((a) => a.topic)),
  );

  if (missedTopics.length > 0) {
    const intervalsInDays = [1, 3, 7];
    const today = todayInItaly();
    // Un argomento sbagliato di nuovo si ripianifica da oggi: i richiami ancora
    // aperti sullo stesso argomento non si sommano.
    await db
      .delete(reviewItemsTable)
      .where(
        and(
          eq(reviewItemsTable.materialId, material.id),
          eq(reviewItemsTable.studentName, parsed.data.studentName),
          eq(reviewItemsTable.status, "da_fare"),
          inArray(reviewItemsTable.topic, missedTopics),
        ),
      );
    await db.insert(reviewItemsTable).values(
      missedTopics.flatMap((topic) =>
        intervalsInDays.map((days) => ({
          materialId: material.id,
          studentName: parsed.data.studentName,
          topic,
          dueDate: addDaysTo(today, days),
          status: "da_fare",
        })),
      ),
    );
  }

  res.status(201).json(SubmitQuizAttemptResponse.parse(attempt));
});

export default router;
