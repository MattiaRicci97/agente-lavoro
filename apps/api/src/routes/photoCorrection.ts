import { Router, type IRouter } from "express";
import { and, eq, desc } from "drizzle-orm";
import { z } from "zod/v4";
import { db, materialClassesTable, studentsTable, photoCorrectionsTable } from "@sillabo/db";
import { requireAuth, findApprovedStudentForMaterial } from "../middlewares/auth";
import { downloadObject, isOwnUpload } from "../lib/storage";
import { correctPhotoHomework, type ImageMediaType } from "../lib/ai";
import {
  candidateObjectivesForStudentWork,
  toCandidates,
  storeDiagnosis,
  diagnosisForSources,
} from "../lib/diagnosis";
import { scaleForClass, hideUnconfirmed } from "../lib/gradeScale";

const router: IRouter = Router();

const CreateSchema = z.object({
  imageObjectPath: z.string().min(1),
  fileName: z.string().min(1),
  subject: z.string().trim().min(1).max(100),
  gradeLevel: z.string().trim().max(100).optional().default(""),
  assignmentPrompt: z.string().trim().max(2000).optional(),
  materialId: z.number().int().positive().nullable().optional(),
  /** Il corso a cui consegnare: serve a chi ne segue piu' di uno. */
  classId: z.number().int().positive().nullable().optional(),
});

const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // limite prudente per la visione

function mediaTypeFromName(fileName: string): ImageMediaType | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return null;
}

/** Correzione di un compito da foto (studente autenticato). */
router.post("/photo-corrections", requireAuth, async (req, res): Promise<void> => {
  const parsed = CreateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const { imageObjectPath, fileName, subject, gradeLevel, assignmentPrompt, materialId } = parsed.data;

  const mediaType = mediaTypeFromName(fileName);
  if (!mediaType) {
    res.status(400).json({ error: "Formato immagine non supportato. Usa una foto JPG o PNG." });
    return;
  }

  if (!isOwnUpload(req.authUserId!, imageObjectPath)) {
    res.status(400).json({ error: "La foto non è valida: caricala di nuovo." });
    return;
  }
  const viaMaterial = materialId ? await findApprovedStudentForMaterial(req.authUserId!, materialId) : null;
  if (materialId && !viaMaterial) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  // In quale corso finisce la foto: quello scelto, quello del materiale, o
  // l'unico che ha. Con piu' corsi non si tira a indovinare: la vedrebbe il
  // docente sbagliato.
  const memberships = await db
    .select({ name: studentsTable.name, classId: studentsTable.classId })
    .from(studentsTable)
    .where(eq(studentsTable.authUserId, req.authUserId!));
  const chosen = parsed.data.classId ?? viaMaterial?.classId ?? null;
  const membership = chosen !== null ? memberships.find((m) => m.classId === chosen) : memberships.length === 1 ? memberships[0] : undefined;
  if (!membership && (chosen !== null || memberships.length > 1)) {
    res.status(400).json({ error: "Scegli il corso a cui consegnare il compito." });
    return;
  }
  // Il materiale guida la correzione: dev'essere uno di quelli del corso scelto.
  if (materialId && membership) {
    const [link] = await db
      .select({ classId: materialClassesTable.classId })
      .from(materialClassesTable)
      .where(and(eq(materialClassesTable.materialId, materialId), eq(materialClassesTable.classId, membership.classId)));
    if (!link) {
      res.status(400).json({
        error: "Questo materiale non fa parte del corso scelto. Cambia corso, oppure consegna senza collegare un materiale.",
      });
      return;
    }
  }
  const studentName = membership?.name ?? req.authUser!.name;

  let imageBase64: string;
  try {
    const buffer = await downloadObject(req.accessToken!, imageObjectPath);
    if (buffer.length > MAX_IMAGE_BYTES) {
      res.status(400).json({ error: "La foto è troppo grande. Riprova con una foto più leggera." });
      return;
    }
    imageBase64 = buffer.toString("base64");
  } catch (err) {
    req.log.error({ err }, "Impossibile scaricare l'immagine del compito");
    res.status(400).json({ error: "Impossibile leggere la foto caricata. Riprova." });
    return;
  }

  const candidates = await candidateObjectivesForStudentWork({
    classId: membership?.classId ?? null,
    subject,
    gradeLevel,
    materialId: materialId ?? null,
  });

  let result;
  try {
    result = await correctPhotoHomework(
      imageBase64,
      mediaType,
      subject,
      gradeLevel,
      assignmentPrompt ?? null,
      toCandidates(candidates),
    );
  } catch (err) {
    req.log.error({ err }, "Correzione foto fallita");
    res.status(500).json({ error: "La correzione non è riuscita. Riprova con una foto più nitida." });
    return;
  }

  const [row] = await db
    .insert(photoCorrectionsTable)
    .values({
      authUserId: req.authUserId!,
      studentName,
      classId: membership?.classId ?? null,
      gradeScale: await scaleForClass(membership?.classId),
      subject,
      gradeLevel,
      materialId: materialId ?? null,
      assignmentPrompt: assignmentPrompt ?? null,
      imageObjectPath,
      transcription: result.transcription ?? "",
      grade: typeof result.grade === "number" ? Math.round(result.grade) : null,
      feedback: result.feedback ?? "",
      strengths: Array.isArray(result.strengths) ? result.strengths.slice(0, 8) : [],
      improvements: Array.isArray(result.improvements) ? result.improvements.slice(0, 8) : [],
    })
    .returning();

  try {
    const stored = await storeDiagnosis({
      sourceKind: "foto",
      sourceId: row.id,
      authUserId: req.authUserId!,
      classId: membership?.classId ?? null,
      items: result.diagnosis,
      candidates,
    });
    if (!stored) req.log.warn({ photoCorrectionId: row.id }, "Nessuna diagnosi valida dal modello");
  } catch (err) {
    req.log.error({ err, photoCorrectionId: row.id }, "Diagnosi non salvata");
  }

  res.status(201).json(row);
});

/** Storico delle correzioni dello studente autenticato. */
router.get("/photo-corrections/mine", requireAuth, async (req, res): Promise<void> => {
  const rows = await db
    .select()
    .from(photoCorrectionsTable)
    .where(eq(photoCorrectionsTable.authUserId, req.authUserId!))
    .orderBy(desc(photoCorrectionsTable.createdAt))
    .limit(30);
  const diagnosis = await diagnosisForSources(
    "foto",
    rows.filter((r) => r.validationStatus === "validata").map((r) => r.id),
    { onlyValidated: true },
  );
  res.json(
    rows.map((r) => ({
      ...hideUnconfirmed(r),
      diagnosis: (diagnosis.get(r.id) ?? []).map((d) => ({
        exercise: d.exercise,
        objective: d.teacher?.objective ?? null,
        outcome: d.teacher?.outcome ?? d.ai.outcome,
        errorType: d.teacher?.errorType ?? null,
        evidence: d.ai.evidence,
      })),
    })),
  );
});

export default router;
