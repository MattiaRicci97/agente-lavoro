import { Router, type IRouter } from "express";
import { eq, inArray, and } from "drizzle-orm";
import {
  db,
  institutionsTable,
  classesTable,
  studentsTable,
  materialsTable,
  materialClassesTable,
  quizAttemptsTable,
  oralSessionsTable,
  modulesTable,
  institutionModulesTable,
  institutionMembersTable,
} from "@sillabo/db";
import type { GradedAnswerRecord } from "@sillabo/db";
import {
  ListInstitutionsResponse,
  CreateInstitutionBody,
  CreateInstitutionResponse,
  GetInstitutionDashboardParams,
  GetInstitutionDashboardResponse,
  ListInstitutionModulesParams,
  ListInstitutionModulesResponse,
  ToggleInstitutionModuleParams,
  ToggleInstitutionModuleBody,
  ToggleInstitutionModuleResponse,
} from "@sillabo/api-zod";
import { requireTeacher } from "../middlewares/auth";
import { teacherInstitutionIds, teacherCanAccessInstitution } from "../lib/objectives";
import { scaleFor, averageGrade } from "../lib/gradeScale";
import { ActivationRefused, spendCodeForInstitution } from "../lib/teacherActivation";

const router: IRouter = Router();

/** Solo gli istituti in cui il docente lavora: gli altri per lui non esistono. */
router.get("/institutions", requireTeacher, async (req, res): Promise<void> => {
  const ids = await teacherInstitutionIds(req.teacher!.id);
  const rows = ids.length
    ? await db.select().from(institutionsTable).where(inArray(institutionsTable.id, ids)).orderBy(institutionsTable.id)
    : [];
  res.json(ListInstitutionsResponse.parse(rows));
});

router.post("/institutions", requireTeacher, async (req, res): Promise<void> => {
  const parsed = CreateInstitutionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { activationCode, ...data } = parsed.data;
  const teacherId = req.teacher!.id;
  let institution;
  try {
    // Codice, istituto e amministratore insieme: se qualcosa va storto il codice resta buono.
    institution = await db.transaction(async (tx) => {
      await spendCodeForInstitution(tx, teacherId, activationCode);
      const [created] = await tx.insert(institutionsTable).values(data).returning();
      // Chi crea l'istituto ne diventa amministratore: gestisce licenza e utenti.
      await tx.insert(institutionMembersTable).values({ institutionId: created.id, teacherId, role: "amministratore" });
      return created;
    });
  } catch (err) {
    if (!(err instanceof ActivationRefused)) throw err;
    res.status(403).json({ error: err.message });
    return;
  }

  res.status(201).json(CreateInstitutionResponse.parse(institution));
});

router.get("/institutions/:id/dashboard", requireTeacher, async (req, res): Promise<void> => {
  const params = GetInstitutionDashboardParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  if (!(await teacherCanAccessInstitution(req.teacher!.id, params.data.id))) {
    res.status(404).json({ error: "Istituto non trovato" });
    return;
  }

  const [institution] = await db
    .select()
    .from(institutionsTable)
    .where(eq(institutionsTable.id, params.data.id));

  if (!institution) {
    res.status(404).json({ error: "Istituto non trovato" });
    return;
  }

  const classes = await db
    .select()
    .from(classesTable)
    .where(eq(classesTable.institutionId, institution.id));
  const classIds = classes.map((c) => c.id);

  const students = classIds.length
    ? await db.select().from(studentsTable).where(inArray(studentsTable.classId, classIds))
    : [];

  const materialClassLinks = classIds.length
    ? await db
        .select({ materialId: materialClassesTable.materialId, classId: materialClassesTable.classId })
        .from(materialClassesTable)
        .where(inArray(materialClassesTable.classId, classIds))
    : [];
  const materialIds = Array.from(new Set(materialClassLinks.map((l) => l.materialId)));

  const materials = materialIds.length
    ? await db.select().from(materialsTable).where(inArray(materialsTable.id, materialIds))
    : [];

  // Lo stesso materiale puo' essere usato anche altrove: contano solo le prove
  // delle classi di questo istituto.
  const quizAttempts = classIds.length
    ? await db.select().from(quizAttemptsTable).where(inArray(quizAttemptsTable.classId, classIds))
    : [];
  const scale = scaleFor(institution.kind, institution.gradeScale);
  // La media delle interrogazioni si fa sui voti firmati, nella scala dell'istituto.
  const signedOrals = classIds.length
    ? await db
        .select({ grade: oralSessionsTable.teacherGrade })
        .from(oralSessionsTable)
        .where(
          and(
            inArray(oralSessionsTable.classId, classIds),
            eq(oralSessionsTable.validationStatus, "validata"),
            eq(oralSessionsTable.gradeScale, scale),
          ),
        )
    : [];

  const averageQuizScorePercent = quizAttempts.length
    ? Math.round(
        (quizAttempts.reduce((sum, a) => sum + (a.total > 0 ? a.score / a.total : 0), 0) /
          quizAttempts.length) *
          1000,
      ) / 10
    : 0;

  const averageOralGrade = averageGrade(signedOrals.map((o) => o.grade), scale);

  const topicStats = new Map<string, { correct: number; total: number }>();
  for (const attempt of quizAttempts) {
    const gradedAnswers = attempt.gradedAnswers as GradedAnswerRecord[];
    for (const answer of gradedAnswers) {
      if (!answer.topic) continue;
      const stat = topicStats.get(answer.topic) ?? { correct: 0, total: 0 };
      stat.total += 1;
      if (answer.correct) stat.correct += 1;
      topicStats.set(answer.topic, stat);
    }
  }
  const topicGaps = Array.from(topicStats.entries())
    .map(([topic, stat]) => ({
      topic,
      accuracyRate: stat.total > 0 ? Math.round((stat.correct / stat.total) * 1000) / 10 : 0,
      attemptsCount: stat.total,
    }))
    .sort((a, b) => a.accuracyRate - b.accuracyRate);

  const classBreakdown = classes.map((cls) => {
    const classAttempts = quizAttempts.filter((a) => a.classId === cls.id);
    const classAvg = classAttempts.length
      ? Math.round(
          (classAttempts.reduce((sum, a) => sum + (a.total > 0 ? a.score / a.total : 0), 0) /
            classAttempts.length) *
            1000,
        ) / 10
      : 0;
    return {
      classId: cls.id,
      className: cls.name,
      studentsCount: students.filter((s) => s.classId === cls.id).length,
      averageQuizScorePercent: classAvg,
      atRiskCount: 0,
    };
  });

  res.json(
    GetInstitutionDashboardResponse.parse({
      institutionId: institution.id,
      institutionName: institution.name,
      classesCount: classes.length,
      // Persone, non iscrizioni: chi segue tre corsi e' uno.
      studentsCount: new Set(students.map((s) => s.authUserId ?? `riga-${s.id}`)).size,
      materialsCount: materials.length,
      averageQuizScorePercent,
      averageOralGrade,
      topicGaps,
      // Nessuna lista di "studenti a rischio": si guarda agli obiettivi, non alle persone.
      atRiskStudents: [],
      classBreakdown,
    }),
  );
});

router.get("/institutions/:id/modules", requireTeacher, async (req, res): Promise<void> => {
  const params = ListInstitutionModulesParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  if (!(await teacherCanAccessInstitution(req.teacher!.id, params.data.id))) {
    res.status(404).json({ error: "Istituto non trovato" });
    return;
  }

  const modules = await db.select().from(modulesTable).orderBy(modulesTable.id);
  const activations = await db
    .select()
    .from(institutionModulesTable)
    .where(eq(institutionModulesTable.institutionId, params.data.id));
  const activeByModuleId = new Map(activations.map((a) => [a.moduleId, a.active]));

  const result = modules.map((m) => ({
    ...m,
    active: activeByModuleId.get(m.id) ?? false,
  }));

  res.json(ListInstitutionModulesResponse.parse(result));
});

router.patch("/institutions/:id/modules/:moduleId", requireTeacher, async (req, res): Promise<void> => {
  const params = ToggleInstitutionModuleParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  if (!(await teacherCanAccessInstitution(req.teacher!.id, params.data.id))) {
    res.status(404).json({ error: "Istituto non trovato" });
    return;
  }

  // I moduli fanno parte della licenza: li accende e spegne chi amministra.
  const [admin] = await db
    .select({ id: institutionMembersTable.id })
    .from(institutionMembersTable)
    .where(
      and(
        eq(institutionMembersTable.institutionId, params.data.id),
        eq(institutionMembersTable.teacherId, req.teacher!.id),
        eq(institutionMembersTable.role, "amministratore"),
      ),
    );
  if (!admin) {
    res.status(403).json({ error: "Solo un amministratore dell'istituto può attivare i moduli" });
    return;
  }

  const parsed = ToggleInstitutionModuleBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [module] = await db.select().from(modulesTable).where(eq(modulesTable.id, params.data.moduleId));
  if (!module) {
    res.status(404).json({ error: "Modulo non trovato" });
    return;
  }

  const [existing] = await db
    .select()
    .from(institutionModulesTable)
    .where(
      and(
        eq(institutionModulesTable.institutionId, params.data.id),
        eq(institutionModulesTable.moduleId, params.data.moduleId),
      ),
    );

  if (existing) {
    await db
      .update(institutionModulesTable)
      .set({ active: parsed.data.active })
      .where(eq(institutionModulesTable.id, existing.id));
  } else {
    await db.insert(institutionModulesTable).values({
      institutionId: params.data.id,
      moduleId: params.data.moduleId,
      active: parsed.data.active,
    });
  }

  res.json(
    ToggleInstitutionModuleResponse.parse({
      ...module,
      active: parsed.data.active,
    }),
  );
});

export default router;
