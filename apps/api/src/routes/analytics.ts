import { Router, type IRouter } from "express";
import { eq, sql, desc, inArray, and, or, isNull, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  db,
  materialsTable,
  questionsTable,
  quizAttemptsTable,
  oralSessionsTable,
  materialClassesTable,
} from "@sillabo/db";
import type { GradedAnswerRecord } from "@sillabo/db";
import {
  GetMaterialAnalyticsParams,
  GetMaterialAnalyticsResponse,
  GetDashboardSummaryResponse,
} from "@sillabo/api-zod";
import { attachClassIds } from "../lib/materialClasses";
import { teacherCanManageMaterial, teacherMaterialIds } from "../lib/materialAccess";
import { teacherClassIds } from "../lib/classAccess";
import { averageGrade, isGradeScale } from "../lib/gradeScale";
import { requireTeacher } from "../middlewares/auth";

const router: IRouter = Router();

/**
 * Un materiale puo' essere condiviso con classi di altri: il docente vede le
 * prove delle proprie (e quelle nate prima che si salvasse la classe).
 */
async function classScope(teacherId: number): Promise<(col: AnyPgColumn) => SQL> {
  const ids = await teacherClassIds(teacherId);
  return (col) => (ids.length ? or(isNull(col), inArray(col, ids))! : isNull(col));
}

router.get("/materials/:id/analytics", requireTeacher, async (req, res): Promise<void> => {
  const params = GetMaterialAnalyticsParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  // Le statistiche contengono nomi e voti degli studenti: le vede solo
  // il docente che ha caricato il materiale o che ha la classe collegata.
  if (!(await teacherCanManageMaterial(req.teacher!.id, params.data.id))) {
    res.status(404).json({ error: "Materiale non trovato" });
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

  const ofMyClasses = await classScope(req.teacher!.id);
  const quizAttempts = await db
    .select()
    .from(quizAttemptsTable)
    .where(and(eq(quizAttemptsTable.materialId, material.id), ofMyClasses(quizAttemptsTable.classId)));

  const oralSessions = await db
    .select()
    .from(oralSessionsTable)
    .where(and(eq(oralSessionsTable.materialId, material.id), ofMyClasses(oralSessionsTable.classId)));

  const studentNames = new Set<string>([
    ...quizAttempts.map((a) => a.studentName),
    ...oralSessions.map((s) => s.studentName),
  ]);

  const averageQuizScorePercent = quizAttempts.length
    ? Math.round(
        (quizAttempts.reduce((sum, a) => sum + (a.total > 0 ? a.score / a.total : 0), 0) /
          quizAttempts.length) *
          1000,
      ) / 10
    : 0;

  // Solo voti firmati, e solo quelli nella scala piu' recente (non si mescolano).
  const signed = oralSessions
    .filter((s) => s.validationStatus === "validata" && s.teacherGrade !== null)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const scale = isGradeScale(signed[0]?.gradeScale) ? signed[0].gradeScale : "decimi";
  const averageOralGrade = averageGrade(signed.filter((s) => s.gradeScale === scale).map((s) => s.teacherGrade), scale);

  const topicStats = new Map<string, { correct: number; total: number }>();
  for (const attempt of quizAttempts) {
    const gradedAnswers = attempt.gradedAnswers as GradedAnswerRecord[];
    for (const answer of gradedAnswers) {
      const stat = topicStats.get(answer.topic) ?? { correct: 0, total: 0 };
      stat.total += 1;
      if (answer.correct) stat.correct += 1;
      topicStats.set(answer.topic, stat);
    }
  }

  const topicGaps = Array.from(topicStats.entries())
    .filter(([topic]) => topic)
    .map(([topic, stat]) => ({
      topic,
      accuracyRate: stat.total > 0 ? Math.round((stat.correct / stat.total) * 1000) / 10 : 0,
      attemptsCount: stat.total,
    }))
    .sort((a, b) => a.accuracyRate - b.accuracyRate);

  res.json(
    GetMaterialAnalyticsResponse.parse({
      materialId: material.id,
      studentsCount: studentNames.size,
      quizAttemptsCount: quizAttempts.length,
      averageQuizScorePercent,
      oralSessionsCount: oralSessions.length,
      averageOralGrade,
      topicGaps,
      // Nessuna lista di "studenti a rischio": le difficolta' si leggono sugli obiettivi, non sulle persone.
      atRiskStudents: [],
    }),
  );
});

router.get("/dashboard-summary", requireTeacher, async (req, res): Promise<void> => {
  // La panoramica riguarda il lavoro di questo docente, non l'intera piattaforma.
  const myMaterialIds = await teacherMaterialIds(req.teacher!.id);
  if (!myMaterialIds.length) {
    res.json(
      GetDashboardSummaryResponse.parse({
        materialsCount: 0,
        totalQuestions: 0,
        totalQuizAttempts: 0,
        totalOralSessions: 0,
        averageQuizScorePercent: 0,
        recentMaterials: [],
      }),
    );
    return;
  }

  const materialRows = await db
    .select({
      id: materialsTable.id,
      title: materialsTable.title,
      subject: materialsTable.subject,
      gradeLevel: materialsTable.gradeLevel,
      content: materialsTable.content,
      fileUrl: materialsTable.fileUrl,
      fileName: materialsTable.fileName,
      curriculumTopic: materialsTable.curriculumTopic,
      curriculumSubtopic: materialsTable.curriculumSubtopic,
      simplifiedContent: materialsTable.simplifiedContent,
      createdAt: materialsTable.createdAt,
      questionCount: sql<number>`count(distinct ${questionsTable.id})::int`,
    })
    .from(materialsTable)
    .leftJoin(questionsTable, eq(questionsTable.materialId, materialsTable.id))
    .where(inArray(materialsTable.id, myMaterialIds))
    .groupBy(materialsTable.id)
    .orderBy(desc(materialsTable.createdAt));

  const materials = await attachClassIds(materialRows);

  const [{ totalQuestions } = { totalQuestions: 0 }] = await db
    .select({ totalQuestions: sql<number>`count(*)::int` })
    .from(questionsTable)
    .where(inArray(questionsTable.materialId, myMaterialIds));

  const ofMyClasses = await classScope(req.teacher!.id);
  const quizAttempts = await db
    .select()
    .from(quizAttemptsTable)
    .where(and(inArray(quizAttemptsTable.materialId, myMaterialIds), ofMyClasses(quizAttemptsTable.classId)));
  const [{ totalOralSessions } = { totalOralSessions: 0 }] = await db
    .select({ totalOralSessions: sql<number>`count(*)::int` })
    .from(oralSessionsTable)
    .where(and(inArray(oralSessionsTable.materialId, myMaterialIds), ofMyClasses(oralSessionsTable.classId)));

  const averageQuizScorePercent = quizAttempts.length
    ? Math.round(
        (quizAttempts.reduce((sum, a) => sum + (a.total > 0 ? a.score / a.total : 0), 0) /
          quizAttempts.length) *
          1000,
      ) / 10
    : 0;

  res.json(
    GetDashboardSummaryResponse.parse({
      materialsCount: materials.length,
      totalQuestions,
      totalQuizAttempts: quizAttempts.length,
      totalOralSessions,
      averageQuizScorePercent,
      recentMaterials: materials.slice(0, 5),
    }),
  );
});

export default router;
