import { Router, type IRouter } from "express";
import { eq, sql, desc, and } from "drizzle-orm";
import { db, materialsTable, materialClassesTable, questionsTable, materialObjectivesTable, materialViewsTable, writtenExamsTable, writtenExamSubmissionsTable } from "@sillabo/db";
import {
  CreateMaterialBody,
  ListMaterialsResponse,
  GetMaterialParams,
  GetMaterialResponse,
  DeleteMaterialParams,
  SimplifyMaterialParams,
  SimplifyMaterialResponse,
} from "@sillabo/api-zod";
import { classifyCurriculumTopic, generateSimplifiedContent, generateWrittenExamPrompt } from "../lib/ai";
import { z } from "zod/v4";
import { attachClassIds } from "../lib/materialClasses";
import { teacherClassIds } from "../lib/classAccess";
import { isOwnUpload } from "../lib/storage";
import { deleteDiagnosisForSources } from "../lib/diagnosis";
import { dropEvidenceForSources } from "../lib/mastery";
import { materialVisibilityFilter, teacherCanManageMaterial, isOnlyTutorOf } from "../lib/materialAccess";
import { announceToClasses } from "../lib/classFeed";
import { candidateObjectivesForMaterial } from "../lib/objectives";
import { indexMaterial } from "../lib/courseSearch";
import {
  extractTextFromUploadedFile,
  UnsupportedFileTypeError,
  EmptyExtractedContentError,
} from "../lib/fileExtraction";
import { requireAuth, requireTeacher } from "../middlewares/auth";
import { enrolmentsForMaterial } from "../lib/deliveryCourse";

const router: IRouter = Router();

const materialColumns = {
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
};

/**
 * Genera una verifica stampabile (solo testo) dal materiale, per l'uso in
 * classe su carta. Non salva nulla: il docente la stampa o la salva in PDF.
 */
router.post("/materials/:id/printable-exam", requireTeacher, async (req, res): Promise<void> => {
  const materialId = Number(req.params.id);
  if (!Number.isInteger(materialId)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }
  const parsed = z.object({ examType: z.enum(["tema", "versione", "problema"]) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [material] = await db.select().from(materialsTable).where(eq(materialsTable.id, materialId));
  if (!material || !(await teacherCanManageMaterial(req.teacher!.id, material.id))) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  try {
    const { prompt } = await generateWrittenExamPrompt(
      parsed.data.examType,
      material.title,
      material.subject,
      material.gradeLevel,
      material.content,
    );
    res.json({
      prompt,
      title: material.title,
      subject: material.subject,
      gradeLevel: material.gradeLevel,
      examType: parsed.data.examType,
    });
  } catch (err) {
    req.log.error({ err }, "Printable exam generation failed");
    res.status(500).json({ error: "Impossibile generare la verifica. Riprova." });
  }
});

router.get("/materials", requireAuth, async (req, res): Promise<void> => {
  // Ogni utente vede solo i materiali propri o assegnati alle sue classi.
  const visible = await materialVisibilityFilter(req);
  if (!visible) {
    res.json([]);
    return;
  }

  const rows = await db
    .select({
      ...materialColumns,
      questionCount: sql<number>`count(${questionsTable.id})::int`,
    })
    .from(materialsTable)
    .leftJoin(questionsTable, eq(questionsTable.materialId, materialsTable.id))
    .where(visible)
    .groupBy(materialsTable.id)
    .orderBy(desc(materialsTable.createdAt));

  res.json(ListMaterialsResponse.parse(await attachClassIds(rows)));
});

router.post("/materials", requireTeacher, async (req, res): Promise<void> => {
  const parsed = CreateMaterialBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { classIds: requestedClassIds, fileUrl, fileName, content, ...rest } = parsed.data;
  const classIds = Array.from(new Set(requestedClassIds ?? []));

  // Si condivide solo con le classi in cui si insegna.
  const mine = new Set(await teacherClassIds(req.teacher!.id));
  if (classIds.some((id) => !mine.has(id))) {
    res.status(403).json({ error: "Puoi condividere il materiale solo con le tue classi" });
    return;
  }

  let finalContent = content?.trim() ?? "";

  if (fileUrl) {
    if (!fileName) {
      res.status(400).json({ error: "fileName e' richiesto quando si carica un file" });
      return;
    }
    if (!isOwnUpload(req.authUserId!, fileUrl)) {
      res.status(400).json({ error: "Il file non è valido: caricalo di nuovo." });
      return;
    }
    try {
      finalContent = await extractTextFromUploadedFile(req.accessToken!, fileUrl, fileName);
    } catch (err) {
      if (err instanceof UnsupportedFileTypeError || err instanceof EmptyExtractedContentError) {
        res.status(400).json({ error: err.message });
        return;
      }
      req.log.error({ err }, "Failed to extract text from uploaded file");
      res.status(500).json({ error: "Impossibile leggere il file caricato. Riprova." });
      return;
    }
  }

  if (!finalContent || finalContent.length < 10) {
    res
      .status(400)
      .json({ error: "Carica un file (PDF/Word) o incolla il contenuto del materiale (minimo 10 caratteri)" });
    return;
  }

  // Tipo e data della lezione non fanno parte dello schema generato.
  const extra = z
    .object({
      kind: z.enum(["documento", "lezione"]).optional(),
      lessonDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    })
    .safeParse(req.body);
  const kind = extra.success ? (extra.data.kind ?? "documento") : "documento";
  const lessonDate = extra.success && kind === "lezione" ? (extra.data.lessonDate ?? null) : null;

  const materialInput = {
    ...rest,
    kind,
    lessonDate,
    teacherId: req.teacher!.id,
    content: finalContent,
    fileUrl: fileUrl ?? null,
    fileName: fileName ?? null,
  };
  const [material] = await db.insert(materialsTable).values(materialInput).returning();

  // Entra nell'archivio del corso, su cui lavora la chat di ripasso.
  try {
    await indexMaterial(material);
  } catch (err) {
    req.log.error({ err, materialId: material.id }, "Indicizzazione del materiale non riuscita (verra' ritentata alla prima ricerca)");
  }

  if (classIds.length) {
    await db
      .insert(materialClassesTable)
      .values(classIds.map((classId) => ({ materialId: material.id, classId })));

    // Il materiale condiviso compare sulla bacheca delle classi interessate.
    await announceToClasses({
      classIds,
      teacherId: req.teacher!.id,
      authorName: req.teacher!.name,
      kind: "materiale",
      title: `Nuovo materiale: ${material.title}`,
      body: `Ho caricato il materiale di ${material.subject}. Trovate quiz e ripasso collegati.`,
      materialId: material.id,
    });
  }

  req.log.info({ materialId: material.id }, "Classifying curriculum topic");
  try {
    // Se l'istituto ha una mappa degli obiettivi per questa materia, l'assistente
    // sceglie tra quelli; il collegamento resta una proposta ("ai") che il
    // docente puo' correggere dalla pagina del materiale.
    const candidates = await candidateObjectivesForMaterial(req.teacher!.id, material.subject, material.gradeLevel);
    const { topic, subtopic, objectiveCodes } = await classifyCurriculumTopic(
      material.title,
      material.subject,
      material.gradeLevel,
      material.content,
      candidates.map((c) => ({ code: c.code, title: c.title })),
    );
    const chosen = candidates.filter((c) => objectiveCodes.includes(c.code));
    if (chosen.length) {
      await db
        .insert(materialObjectivesTable)
        .values(chosen.map((c) => ({ materialId: material.id, objectiveId: c.id, source: "ai" })))
        .onConflictDoNothing();
    }
    const [updated] = await db
      .update(materialsTable)
      .set({ curriculumTopic: topic, curriculumSubtopic: subtopic })
      .where(eq(materialsTable.id, material.id))
      .returning();

    res
      .status(201)
      .json(GetMaterialResponse.parse({ ...updated, classIds: classIds, questionCount: 0 }));
  } catch (err) {
    req.log.error({ err }, "Curriculum classification failed, saving material without tags");
    res
      .status(201)
      .json(GetMaterialResponse.parse({ ...material, classIds: classIds, questionCount: 0 }));
  }
});

router.get("/materials/:id", requireAuth, async (req, res): Promise<void> => {
  const params = GetMaterialParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const visible = await materialVisibilityFilter(req);
  const [row] = visible
    ? await db
        .select({
          ...materialColumns,
          questionCount: sql<number>`count(${questionsTable.id})::int`,
        })
        .from(materialsTable)
        .leftJoin(questionsTable, eq(questionsTable.materialId, materialsTable.id))
        .where(and(eq(materialsTable.id, params.data.id), visible))
        .groupBy(materialsTable.id)
    : [];

  if (!row) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  const [withClassIds] = await attachClassIds([row]);
  res.json(GetMaterialResponse.parse(withClassIds));

  // Se chi apre e' uno studente della classe, si annota che l'ha aperto (prima
  // e ultima volta). E' un di piu': se fallisce, il materiale si apre lo stesso.
  try {
    // Se il materiale e' in piu' corsi suoi, l'ha aperto per tutti.
    const enrolments = await enrolmentsForMaterial(req.authUserId!, row.id);
    if (enrolments.length) {
      await db
        .insert(materialViewsTable)
        .values(enrolments.map((e) => ({ materialId: row.id, studentId: e.id })))
        .onConflictDoUpdate({
          target: [materialViewsTable.materialId, materialViewsTable.studentId],
          set: { lastSeenAt: new Date() },
        });
    }
  } catch (err) {
    req.log.warn({ err, materialId: row.id }, "Apertura del materiale non annotata");
  }
});

router.post("/materials/:id/simplify", requireTeacher, async (req, res): Promise<void> => {
  const params = SimplifyMaterialParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [material] = await db.select().from(materialsTable).where(eq(materialsTable.id, params.data.id));
  if (!material || !(await teacherCanManageMaterial(req.teacher!.id, material.id))) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  req.log.info({ materialId: material.id }, "Generating simplified BES/DSA content");

  const simplifiedContent = await generateSimplifiedContent(
    material.title,
    material.subject,
    material.gradeLevel,
    material.content,
  );

  const [row] = await db
    .update(materialsTable)
    .set({ simplifiedContent })
    .where(eq(materialsTable.id, material.id))
    .returning();

  const [{ questionCount }] = await db
    .select({ questionCount: sql<number>`count(*)::int` })
    .from(questionsTable)
    .where(eq(questionsTable.materialId, material.id));

  const [withClassIds] = await attachClassIds([row]);
  res.json(SimplifyMaterialResponse.parse({ ...withClassIds, questionCount }));
});

router.delete("/materials/:id", requireTeacher, async (req, res): Promise<void> => {
  const params = DeleteMaterialParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  // Si cancella solo il proprio materiale (o quello assegnato a una propria classe).
  if (!(await teacherCanManageMaterial(req.teacher!.id, params.data.id))) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  // Chi e' solo tutor prepara, non toglie: con il materiale sparirebbero anche
  // le prove e i voti firmati dal docente.
  if (await isOnlyTutorOf(req.teacher!.id, params.data.id)) {
    res.status(403).json({ error: "Un tutor non può eliminare i materiali del corso: chiedi al docente" });
    return;
  }

  // La cancellazione porta via i compiti e le consegne: diagnosi ed evidenze,
  // che non hanno una chiave esterna, vanno tolte prima.
  const submissions = await db
    .select({ id: writtenExamSubmissionsTable.id })
    .from(writtenExamSubmissionsTable)
    .innerJoin(writtenExamsTable, eq(writtenExamsTable.id, writtenExamSubmissionsTable.examId))
    .where(eq(writtenExamsTable.materialId, params.data.id));
  await deleteDiagnosisForSources("scritto", submissions.map((x) => x.id));
  await dropEvidenceForSources("scritto", submissions.map((x) => x.id));

  const [deleted] = await db
    .delete(materialsTable)
    .where(eq(materialsTable.id, params.data.id))
    .returning();

  if (!deleted) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  res.sendStatus(204);
});

export default router;
