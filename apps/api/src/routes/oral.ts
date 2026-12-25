import { z } from "zod/v4";
import { searchCourse, sourceLabel } from "../lib/courseSearch";
import { Router, type IRouter } from "express";
import { eq, asc, desc } from "drizzle-orm";
import { db, materialsTable, oralSessionsTable, oralMessagesTable, teachersTable } from "@sillabo/db";
import {
  StartOralSessionParams,
  StartOralSessionBody,
  StartOralSessionResponse,
  ListOralSessionsParams,
  ListOralSessionsResponse,
  GetOralSessionParams,
  GetOralSessionResponse,
  ReplyToOralSessionParams,
  ReplyToOralSessionBody,
  ReplyToOralSessionResponse,
} from "@sillabo/api-zod";
import { isClassTeacher } from "../lib/classAccess";
import { teacherCanManageMaterial } from "../lib/materialAccess";
import { nextOralExamTurn } from "../lib/ai";
import { requireAuth } from "../middlewares/auth";
import { chooseCourse, enrolmentsForMaterial } from "../lib/deliveryCourse";
import { scaleForClass, hideUnconfirmed } from "../lib/gradeScale";

const router: IRouter = Router();

async function loadSessionWithMessages(sessionId: number) {
  const [session] = await db
    .select()
    .from(oralSessionsTable)
    .where(eq(oralSessionsTable.id, sessionId));

  if (!session) return null;

  const messages = await db
    .select()
    .from(oralMessagesTable)
    .where(eq(oralMessagesTable.sessionId, sessionId))
    .orderBy(asc(oralMessagesTable.id));

  // Una correzione preparata dal tutor resta "in correzione" finche' il docente non la conferma.
  return { ...hideUnconfirmed(session), messages };
}

/**
 * L'interrogazione e' dello studente che la fa. La puo' leggere anche chi
 * insegna nella sua classe (o, per le piu' vecchie senza classe, chi gestisce
 * il materiale); nessun altro.
 */
async function canReadSession(
  authUserId: string,
  session: { authUserId: string | null; classId: number | null; materialId: number },
): Promise<boolean> {
  if (session.authUserId === authUserId) return true;
  const [teacher] = await db.select({ id: teachersTable.id }).from(teachersTable).where(eq(teachersTable.authUserId, authUserId));
  if (!teacher) return false;
  return session.classId !== null
    ? isClassTeacher(teacher.id, session.classId)
    : teacherCanManageMaterial(teacher.id, session.materialId);
}

router.post("/materials/:id/oral-sessions", requireAuth, async (req, res): Promise<void> => {
  const params = StartOralSessionParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = StartOralSessionBody.safeParse(req.body);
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

  req.log.info({ materialId: material.id }, "Starting oral exam session");

  // Interrogazione su un argomento del corso: i passaggi su cui verte vengono
  // cercati in TUTTO il corso (documenti e lezioni) e fissati all'avvio.
  const topicParse = z.object({ topic: z.string().trim().min(2).max(200).optional() }).safeParse(req.body);
  const topic = topicParse.success ? (topicParse.data.topic ?? null) : null;
  let focusContent: string | null = null;
  if (topic) {
    const passages = await searchCourse({ classId: student.classId, subject: material.subject, query: topic, limit: 8 });
    if (passages.length) focusContent = passages.map((p) => `(${sourceLabel(p)})\n${p.content}`).join("\n\n");
  }

  // Prima la domanda, poi la sessione: se l'assistente non risponde non resta
  // un'interrogazione vuota.
  const turn = await nextOralExamTurn(
    focusContent ? topic! : material.title,
    material.subject,
    focusContent ?? material.content,
    [],
  );

  const [session] = await db
    .insert(oralSessionsTable)
    .values({
      materialId: material.id,
      authUserId: req.authUserId!,
      classId: student.classId,
      gradeScale: await scaleForClass(student.classId),
      studentName: student.name,
      status: "in_corso",
      focusTopic: focusContent ? topic : null,
      focusContent,
    })
    .returning();

  const [firstMessage] = await db
    .insert(oralMessagesTable)
    .values({ sessionId: session.id, role: "examiner", content: turn.reply })
    .returning();

  res.status(201).json(
    StartOralSessionResponse.parse({
      ...session,
      messages: [firstMessage],
    }),
  );
});

router.get("/materials/:id/oral-sessions/history", requireAuth, async (req, res): Promise<void> => {
  const params = ListOralSessionsParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const rows = await db
    .select()
    .from(oralSessionsTable)
    .where(eq(oralSessionsTable.materialId, params.data.id))
    .orderBy(desc(oralSessionsTable.createdAt));

  const visible = [];
  for (const r of rows) if (await canReadSession(req.authUserId!, r)) visible.push(r);
  res.json(ListOralSessionsResponse.parse(visible.map(hideUnconfirmed)));
});

router.get("/oral-sessions/:id", requireAuth, async (req, res): Promise<void> => {
  const params = GetOralSessionParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const result = await loadSessionWithMessages(params.data.id);
  if (!result || !(await canReadSession(req.authUserId!, result))) {
    res.status(404).json({ error: "Sessione non trovata" });
    return;
  }

  res.json(GetOralSessionResponse.parse(result));
});

router.post("/oral-sessions/:id/messages", requireAuth, async (req, res): Promise<void> => {
  const params = ReplyToOralSessionParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = ReplyToOralSessionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const existing = await loadSessionWithMessages(params.data.id);
  // Risponde solo lo studente interrogato.
  if (!existing || existing.authUserId !== req.authUserId) {
    res.status(404).json({ error: "Sessione non trovata" });
    return;
  }

  if (existing.status === "completata") {
    res.json(GetOralSessionResponse.parse(existing));
    return;
  }

  const [material] = await db
    .select()
    .from(materialsTable)
    .where(eq(materialsTable.id, existing.materialId));

  if (!material) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  const transcript = [...existing.messages, { role: "student", content: parsed.data.content }].map((m) => ({
    role: m.role as "examiner" | "student",
    content: m.content,
  }));

  req.log.info({ sessionId: existing.id }, "Processing next oral exam turn");

  const turn = await nextOralExamTurn(
    existing.focusContent ? (existing.focusTopic ?? material.title) : material.title,
    material.subject,
    existing.focusContent ?? material.content,
    transcript,
  );

  // Risposta e replica si salvano insieme: se l'assistente non risponde, lo
  // studente riprova senza ritrovarsi il messaggio doppio.
  const [studentMessage, examinerMessage] = await db
    .insert(oralMessagesTable)
    .values([
      { sessionId: existing.id, role: "student", content: parsed.data.content },
      { sessionId: existing.id, role: "examiner", content: turn.reply },
    ])
    .returning();

  let session = existing;
  if (turn.finished) {
    const [updated] = await db
      .update(oralSessionsTable)
      .set({ status: "completata", grade: typeof turn.grade === "number" ? Math.round(turn.grade) : null, feedback: turn.feedback })
      .where(eq(oralSessionsTable.id, existing.id))
      .returning();
    session = { ...updated, messages: existing.messages };
  }

  res.json(
    ReplyToOralSessionResponse.parse({
      ...session,
      messages: [...existing.messages, studentMessage, examinerMessage],
    }),
  );
});

export default router;
