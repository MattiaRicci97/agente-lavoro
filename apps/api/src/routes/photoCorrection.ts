import { Router, type IRouter } from "express";
import { eq, desc } from "drizzle-orm";
import { z } from "zod/v4";
import { db, photoCorrectionsTable } from "@sillabo/db";
import { requireAuth } from "../middlewares/auth";
import { allEnrolments, chooseCourse, enrolmentsForMaterial, type Enrolment } from "../lib/deliveryCourse";
import { downloadObject, isOwnUpload } from "../lib/storage";
import { correctPhotoHomework, type ImageMediaType } from "../lib/ai";
import { AiLimitError } from "../lib/aiBudget";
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

/** Senza correzione la foto non viene salvata: chi l'ha mandata deve saperlo, e sapere cosa fare. */
const NOT_DELIVERED = {
  person:
    "La foto non è stata consegnata al docente: per oggi hai raggiunto il limite di uso dell'assistente. " +
    "Riprova domani, oppure consegna il compito direttamente al docente.",
  month:
    "La foto non è stata consegnata al docente: l'assistente ha raggiunto il limite di spesa di questo mese ed è in pausa. " +
    "Riprova il mese prossimo, oppure consegna il compito direttamente al docente.",
  institution:
    "La foto non è stata consegnata al docente: l'assistente ha raggiunto il limite di questo mese per il tuo istituto ed è in pausa. " +
    "Riprova il mese prossimo, oppure consegna il compito direttamente al docente.",
  outsider: "La foto non è stata consegnata: l'assistente si attiva quando entri in un corso.",
  other:
    "La correzione non è riuscita e la foto non è stata consegnata al docente. " +
    "Riprova, magari con una foto più nitida, oppure consegna il compito direttamente al docente.",
};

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
  // In quale corso finisce la foto: quello scelto, o l'unico possibile. Chi non
  // ha ancora corsi la fa correggere per se'.
  const options = materialId ? await enrolmentsForMaterial(req.authUserId!, materialId) : await allEnrolments(req.authUserId!);
  if (materialId && !options.length) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }
  let membership: Enrolment | undefined;
  if (options.length || parsed.data.classId) {
    const choice = await chooseCourse(req, options);
    if (!choice.student) {
      res.status(400).json({ error: choice.error });
      return;
    }
    membership = choice.student;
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
    // 429 come per ogni tetto raggiunto, ma con il messaggio della foto al posto di quello generale.
    if (err instanceof AiLimitError) res.status(429).json({ error: NOT_DELIVERED[err.limit] });
    else res.status(500).json({ error: NOT_DELIVERED.other });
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
