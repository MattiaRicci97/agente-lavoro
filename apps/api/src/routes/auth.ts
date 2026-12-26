import { Router, type IRouter } from "express";
import { eq, and, asc, isNull, inArray, sql } from "drizzle-orm";
import {
  db,
  teachersTable,
  studentsTable,
  classesTable,
  classTeachersTable,
  classJoinRequestsTable,
} from "@sillabo/db";
import {
  GetMeResponse,
  SetRoleBody,
  SetRoleResponse,
  CreateJoinRequestBody,
  CreateJoinRequestResponse,
  ListJoinRequestsResponse,
  ListMyJoinRequestsResponse,
  ApproveJoinRequestResponse,
  RejectJoinRequestResponse,
} from "@sillabo/api-zod";
import { requireAuth, requireTeacher, type AuthUser, forgetCachedUser } from "../middlewares/auth";
import { updateUserMetadata } from "../lib/supabase";
import { teacherClassIds } from "../lib/classAccess";
import { ActivationRefused, INVALID_CODE, isActivationCode, useActivationCode } from "../lib/teacherActivation";

const router: IRouter = Router();

/** Supabase non ha salvato il ruolo: la persona puo' riprovare, con lo stesso codice. */
class RoleNotSaved extends Error {}

async function buildMe(user: AuthUser) {
  const authUserId = user.id;
  const role = user.role;

  const [teacher] = await db.select().from(teachersTable).where(eq(teachersTable.authUserId, authUserId));

  const studentRows = await db
    .select({
      id: studentsTable.id,
      classId: studentsTable.classId,
      name: studentsTable.name,
      besDsa: studentsTable.besDsa,
      createdAt: studentsTable.createdAt,
    })
    .from(studentsTable)
    .where(eq(studentsTable.authUserId, authUserId))
    .orderBy(asc(studentsTable.id));

  const requestRows = await db
    .select({
      id: classJoinRequestsTable.id,
      classId: classJoinRequestsTable.classId,
      className: classesTable.name,
      studentName: classJoinRequestsTable.studentName,
      status: classJoinRequestsTable.status,
      createdAt: classJoinRequestsTable.createdAt,
      reviewedAt: classJoinRequestsTable.reviewedAt,
    })
    .from(classJoinRequestsTable)
    .innerJoin(classesTable, eq(classesTable.id, classJoinRequestsTable.classId))
    .where(eq(classJoinRequestsTable.authUserId, authUserId));

  return {
    role,
    teacher: teacher ?? null,
    studentMemberships: studentRows,
    joinRequests: requestRows,
  };
}

/** I corsi dello studente, con il nome del corso e di chi lo tiene. */
router.get("/me/classes", requireAuth, async (req, res): Promise<void> => {
  const rows = await db
    .select({
      classId: classesTable.id,
      name: classesTable.name,
      gradeLevel: classesTable.gradeLevel,
      teacherName: classesTable.teacherName,
      // Se i docenti di questo corso vedono la segnalazione.
      besDsaShared: studentsTable.besDsa,
    })
    .from(studentsTable)
    .innerJoin(classesTable, eq(classesTable.id, studentsTable.classId))
    .where(eq(studentsTable.authUserId, req.authUserId!))
    .orderBy(asc(classesTable.name));
  res.json({ classes: rows });
});

/** Lo studente decide se i docenti di un corso vedono la sua segnalazione BES/DSA. */
router.patch("/me/classes/:classId", requireAuth, async (req, res): Promise<void> => {
  const classId = Number(req.params.classId);
  const share = (req.body as { besDsaShared?: unknown } | undefined)?.besDsaShared;
  if (!Number.isInteger(classId) || typeof share !== "boolean") {
    res.status(400).json({ error: "Richiesta non valida" });
    return;
  }
  const [row] = await db
    .update(studentsTable)
    .set({ besDsa: share })
    .where(and(eq(studentsTable.classId, classId), eq(studentsTable.authUserId, req.authUserId!)))
    .returning({ classId: studentsTable.classId, besDsaShared: studentsTable.besDsa });
  if (!row) {
    res.status(404).json({ error: "Corso non trovato" });
    return;
  }
  res.json(row);
});

router.get("/me", requireAuth, async (req, res): Promise<void> => {
  const me = await buildMe(req.authUser!);
  res.json(GetMeResponse.parse(me));
});

router.post("/onboarding/role", requireAuth, async (req, res): Promise<void> => {
  const parsed = SetRoleBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const authUserId = req.authUserId!;
  const existingRole = req.authUser!.role;

  if (existingRole && existingRole !== parsed.data.role) {
    res.status(409).json({ error: "Il ruolo e' gia' stato impostato" });
    return;
  }

  // Docente lo diventa chi e' gia' registrato come tale o ha il codice del suo
  // istituto. Il ruolo nei metadati non basta: lo puo' cambiare l'utente.
  let known = parsed.data.role !== "docente";
  if (!known) {
    const [teacher] = await db.select({ id: teachersTable.id }).from(teachersTable).where(eq(teachersTable.authUserId, authUserId));
    known = !!teacher;
    if (!known && !isActivationCode(parsed.data.activationCode)) {
      res.status(403).json({
        error: parsed.data.activationCode
          ? INVALID_CODE
          : "Per registrarti come docente serve il codice del tuo istituto, oppure un invito dell'amministratore.",
      });
      return;
    }
  }

  // Salva il ruolo nei metadati dell'utente Supabase, agendo con il suo stesso token.
  const saveRole = async () => {
    try {
      await updateUserMetadata(req.accessToken!, { role: parsed.data.role });
      forgetCachedUser(authUserId);
    } catch (err) {
      req.log.error({ err }, "Failed to persist role in user metadata");
      throw new RoleNotSaved();
    }
  };

  try {
    if (known) await saveRole();
    else {
      // Docente, codice e ruolo insieme: se il ruolo non si salva, il codice non risulta usato.
      await db.transaction(async (tx) => {
        const { name, email } = req.authUser!;
        // Per primo il docente: un doppio clic aspetta qui, e il secondo non cerca di usare un altro codice.
        const [teacher] = await tx
          .insert(teachersTable)
          .values({ authUserId, name, email })
          .onConflictDoNothing({ target: teachersTable.authUserId })
          .returning();
        if (teacher) {
          await useActivationCode(tx, parsed.data.activationCode!, teacher.id);
          const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` }).from(teachersTable);
          if (count === 1) {
            req.log.info({ teacherId: teacher.id }, "First teacher registered, claiming unowned legacy classes");
            const adopted = await tx
              .update(classesTable)
              .set({ teacherId: teacher.id, teacherName: name })
              .where(isNull(classesTable.teacherId))
              .returning({ id: classesTable.id });
            if (adopted.length) {
              await tx
                .insert(classTeachersTable)
                .values(adopted.map((c) => ({ classId: c.id, teacherId: teacher.id, role: "coordinatore" })))
                .onConflictDoNothing();
            }
          }
        }
        await saveRole();
      });
    }
  } catch (err) {
    if (err instanceof ActivationRefused) res.status(403).json({ error: err.message });
    else if (err instanceof RoleNotSaved) res.status(500).json({ error: "Impossibile salvare il ruolo. Riprova." });
    else throw err;
    return;
  }
  req.authUser = { ...req.authUser!, role: parsed.data.role };

  const me = await buildMe(req.authUser!);
  res.json(SetRoleResponse.parse(me));
});

router.post("/join-requests", requireAuth, async (req, res): Promise<void> => {
  const parsed = CreateJoinRequestBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const authUserId = req.authUserId!;
  const [cls] = await db
    .select()
    .from(classesTable)
    .where(eq(classesTable.joinCode, parsed.data.joinCode.trim().toUpperCase()));

  if (!cls) {
    res.status(404).json({ error: "Codice classe non valido" });
    return;
  }

  const [existing] = await db
    .select()
    .from(classJoinRequestsTable)
    .where(
      and(
        eq(classJoinRequestsTable.classId, cls.id),
        eq(classJoinRequestsTable.authUserId, authUserId),
        inArray(classJoinRequestsTable.status, ["pending", "approved"]),
      ),
    );

  if (existing) {
    res.status(409).json({
      error:
        existing.status === "approved"
          ? "Fai gia' parte di questa classe"
          : "Hai gia' una richiesta in attesa per questa classe",
    });
    return;
  }

  const [request] = await db
    .insert(classJoinRequestsTable)
    .values({
      classId: cls.id,
      authUserId,
      studentName: parsed.data.studentName,
      status: "pending",
    })
    .returning();

  res.status(201).json(CreateJoinRequestResponse.parse({ ...request, className: cls.name }));
});

router.get("/join-requests/me", requireAuth, async (req, res): Promise<void> => {
  const rows = await db
    .select({
      id: classJoinRequestsTable.id,
      classId: classJoinRequestsTable.classId,
      className: classesTable.name,
      studentName: classJoinRequestsTable.studentName,
      status: classJoinRequestsTable.status,
      createdAt: classJoinRequestsTable.createdAt,
      reviewedAt: classJoinRequestsTable.reviewedAt,
    })
    .from(classJoinRequestsTable)
    .innerJoin(classesTable, eq(classesTable.id, classJoinRequestsTable.classId))
    .where(eq(classJoinRequestsTable.authUserId, req.authUserId!));

  res.json(ListMyJoinRequestsResponse.parse(rows));
});

router.get("/join-requests", requireTeacher, async (req, res): Promise<void> => {
  const rows = await db
    .select({
      id: classJoinRequestsTable.id,
      classId: classJoinRequestsTable.classId,
      className: classesTable.name,
      studentName: classJoinRequestsTable.studentName,
      status: classJoinRequestsTable.status,
      createdAt: classJoinRequestsTable.createdAt,
      reviewedAt: classJoinRequestsTable.reviewedAt,
    })
    .from(classJoinRequestsTable)
    .innerJoin(classesTable, eq(classesTable.id, classJoinRequestsTable.classId))
    .where(inArray(classesTable.id, await teacherClassIds(req.teacher!.id)));

  res.json(ListJoinRequestsResponse.parse(rows));
});

router.post("/join-requests/:id/approve", requireTeacher, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }

  const [request] = await db
    .select()
    .from(classJoinRequestsTable)
    .innerJoin(classesTable, eq(classesTable.id, classJoinRequestsTable.classId))
    .innerJoin(classTeachersTable, eq(classTeachersTable.classId, classesTable.id))
    .where(and(eq(classJoinRequestsTable.id, id), eq(classTeachersTable.teacherId, req.teacher!.id)));

  if (!request) {
    res.status(404).json({ error: "Richiesta non trovata" });
    return;
  }

  const joinRequest = request.class_join_requests;
  const cls = request.classes;

  if (joinRequest.status !== "pending") {
    res.status(409).json({ error: "Questa richiesta e' gia' stata gestita" });
    return;
  }

  let [student] = await db
    .select()
    .from(studentsTable)
    .where(and(eq(studentsTable.classId, cls.id), eq(studentsTable.authUserId, joinRequest.authUserId)));

  if (!student) {
    // Chi segue gia' altri corsi entra con lo stesso nome; quello che ha
    // svolto finora resta com'e'. La segnalazione BES/DSA non si
    // trasferisce: decide lo studente, corso per corso, se comunicarla.
    const elsewhere = await db
      .select()
      .from(studentsTable)
      .where(eq(studentsTable.authUserId, joinRequest.authUserId))
      .orderBy(asc(studentsTable.id));
    const known = elsewhere[0];

    // Se la classe e' stata precaricata (import CSV), c'e' gia' un'anagrafica
    // con questo nome ma senza account: la si aggancia invece di duplicarla.
    const [preloaded] = await db
      .select()
      .from(studentsTable)
      .where(
        and(
          eq(studentsTable.classId, cls.id),
          isNull(studentsTable.authUserId),
          sql`lower(${studentsTable.name}) = lower(${joinRequest.studentName})`,
        ),
      )
      .limit(1);

    if (preloaded) {
      [student] = await db
        .update(studentsTable)
        .set({ authUserId: joinRequest.authUserId })
        .where(eq(studentsTable.id, preloaded.id))
        .returning();
    } else {
      [student] = await db
        .insert(studentsTable)
        .values({
          classId: cls.id,
          authUserId: joinRequest.authUserId,
          name: known?.name ?? joinRequest.studentName,
        })
        .returning();
    }
  }

  const [updated] = await db
    .update(classJoinRequestsTable)
    .set({ status: "approved", reviewedAt: new Date(), studentId: student.id })
    .where(eq(classJoinRequestsTable.id, id))
    .returning();

  res.json(ApproveJoinRequestResponse.parse({ ...updated, className: cls.name }));
});

router.post("/join-requests/:id/reject", requireTeacher, async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "id non valido" });
    return;
  }

  const [request] = await db
    .select()
    .from(classJoinRequestsTable)
    .innerJoin(classesTable, eq(classesTable.id, classJoinRequestsTable.classId))
    .innerJoin(classTeachersTable, eq(classTeachersTable.classId, classesTable.id))
    .where(and(eq(classJoinRequestsTable.id, id), eq(classTeachersTable.teacherId, req.teacher!.id)));

  if (!request) {
    res.status(404).json({ error: "Richiesta non trovata" });
    return;
  }

  const joinRequest = request.class_join_requests;
  const cls = request.classes;

  if (joinRequest.status !== "pending") {
    res.status(409).json({ error: "Questa richiesta e' gia' stata gestita" });
    return;
  }

  const [updated] = await db
    .update(classJoinRequestsTable)
    .set({ status: "rejected", reviewedAt: new Date() })
    .where(eq(classJoinRequestsTable.id, id))
    .returning();

  res.json(RejectJoinRequestResponse.parse({ ...updated, className: cls.name }));
});

export default router;
