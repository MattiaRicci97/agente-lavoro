import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import {
  db,
  classesTable,
  classJoinRequestsTable,
  classTeachersTable,
  deviceTokensTable,
  fileDeletionsTable,
  institutionMembersTable,
  institutionsTable,
  invitesTable,
  studentsTable,
  teachersTable,
} from "@sillabo/db";
import { removeObjects } from "./storage";
import { LoggableError } from "./loggableError";
import { TUTOR_ROLE } from "./classAccess";

/**
 * Togliere uno studente da un corso e cancellare un account.
 *
 * Molte tabelle ricordano la persona dal suo account e non dalla riga nel
 * corso: qui si elencano tutte. Il test erasure.test.ts cerca l'identificativo
 * in ogni tabella del database, quindi una tabella nuova dimenticata si vede.
 */

/** Non si puo' procedere: il messaggio dice cosa fare prima. */
export class ErasureBlocked extends Error {}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<Tx, "execute">;

const list = (values: Array<number | string>) => sql.join(values.map((v) => sql`${v}`), sql`, `);
const names = async (ex: Executor, q: SQL) => (await ex.execute(q)).rows.map((r) => (r as { name: string }).name);
const exists = async (ex: Executor, relation: string) =>
  (await ex.execute(sql`SELECT to_regclass(${relation}) IS NOT NULL AS ok`)).rows[0].ok === true;

const FILE_KEY = (column: SQL) => sql`substring(${column} from length('/objects/') + 1)`;

/**
 * Cancella i file prima dei dati: il deposito accetta solo quelli messi in
 * lista qui. Se qualcosa resta indietro ci si ferma, con i dati ancora al loro
 * posto, cosi' si puo' riprovare.
 */
async function deleteFiles(keys: string[], actor: { authUserId: string; accessToken: string }): Promise<void> {
  const unique = [...new Set(keys)].filter((k) => k.startsWith("uploads/"));
  if (!unique.length) return;
  await db
    .insert(fileDeletionsTable)
    .values(unique.map((objectName) => ({ objectName, requestedByAuthUserId: actor.authUserId })))
    .onConflictDoUpdate({ target: fileDeletionsTable.objectName, set: { requestedByAuthUserId: actor.authUserId } });
  await removeObjects(actor.accessToken, unique);
  if (await exists(db, "storage.objects")) {
    const left = await names(db, sql`SELECT name FROM storage.objects WHERE bucket_id = 'materials' AND name IN (${list(unique)})`);
    if (left.length) throw new LoggableError(`${left.length} file non cancellati dal deposito`);
  }
  await db.delete(fileDeletionsTable).where(inArray(fileDeletionsTable.objectName, unique));
}

/** I file che una persona ha caricato, anche quelli mai consegnati. */
async function uploadsOf(authUserId: string): Promise<string[]> {
  if (!(await exists(db, "storage.objects"))) return [];
  return names(db, sql`SELECT name FROM storage.objects WHERE bucket_id = 'materials' AND starts_with(name, ${`uploads/${authUserId}/`})`);
}

/**
 * I ripassi della persona, e le righe piu' vecchie che ricordano solo il nome.
 * Un materiale puo' essere di piu' corsi: queste si toccano solo se, in tutti
 * quelli che lo usano, nessun altro (`others`, sulla tabella `s`) puo' averle scritte.
 */
async function deleteReviewsAndNamed(tx: Tx, student: { id: number; classId: number; name: string }, others: SQL): Promise<void> {
  const { id, classId, name } = student;
  await tx.execute(sql`DELETE FROM review_items WHERE student_id = ${id}`);
  const materials = sql`(SELECT mine.material_id FROM material_classes mine WHERE mine.class_id = ${classId} AND NOT EXISTS (
    SELECT 1 FROM material_classes mc JOIN students s ON s.class_id = mc.class_id
    WHERE mc.material_id = mine.material_id AND s.id <> ${id} AND ${others}))`;
  await tx.execute(sql`DELETE FROM review_items WHERE student_id IS NULL AND student_name = ${name} AND material_id IN ${materials}`);
  await tx.execute(sql`UPDATE written_exams SET student_name = NULL, student_answer = NULL, grade = NULL, feedback = NULL
    WHERE student_name = ${name} AND material_id IN ${materials}`);
}

/** Toglie uno studente da un corso, con tutto cio' che ha fatto in quel corso. */
export async function removeStudentFromClass(
  studentId: number,
  actor: { authUserId: string; accessToken: string },
): Promise<void> {
  const [student] = await db.select().from(studentsTable).where(eq(studentsTable.id, studentId));
  if (!student) return;
  const { classId, authUserId, name } = student;

  if (authUserId) {
    await deleteFiles(
      await names(
        db,
        sql`SELECT ${FILE_KEY(sql`image_object_path`)} AS name FROM photo_corrections WHERE auth_user_id = ${authUserId} AND class_id = ${classId}
            UNION SELECT ${FILE_KEY(sql`audio_object_path`)} FROM written_exam_submissions
              WHERE auth_user_id = ${authUserId} AND class_id = ${classId} AND audio_object_path IS NOT NULL`,
      ),
      actor,
    );
  }

  await db.transaction(async (tx) => {
    if (authUserId) {
      // Le prove piu' vecchie non dicono il corso: valgono se il materiale e' solo di questo.
      const others = sql`(SELECT class_id FROM students WHERE auth_user_id = ${authUserId} AND id <> ${studentId})`;
      const here = sql`(class_id = ${classId} OR (class_id IS NULL
        AND material_id IN (SELECT material_id FROM material_classes WHERE class_id = ${classId})
        AND material_id NOT IN (SELECT material_id FROM material_classes WHERE class_id IN ${others})))`;
      for (const table of ["quiz_attempts", "oral_sessions"]) {
        await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE auth_user_id = ${authUserId} AND ${here}`);
      }
      for (const table of ["photo_corrections", "written_exam_submissions", "diagnosis_items", "class_join_requests"]) {
        await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE auth_user_id = ${authUserId} AND class_id = ${classId}`);
      }
      for (const table of ["class_post_comments", "class_post_reads"]) {
        await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE auth_user_id = ${authUserId}
          AND post_id IN (SELECT id FROM class_posts WHERE class_id = ${classId})`);
      }
    }
    // Anche un altro corso della stessa persona conta: le sue righe non sono di questo.
    await deleteReviewsAndNamed(tx, student, sql`(s.name = ${name} OR s.auth_user_id = ${authUserId})`);
    await tx.delete(classJoinRequestsTable).where(eq(classJoinRequestsTable.studentId, studentId));
    // Il resto (padronanza, recuperi, osservazioni, scrutinio...) segue questa riga.
    await tx.delete(studentsTable).where(eq(studentsTable.id, studentId));
  });
}

/** Gli inviti a un indirizzo, accettati o no: lo ricordano anche se nessuno li ha mai aperti. */
async function deleteInvitesTo(tx: Tx, email: string): Promise<void> {
  await tx.delete(invitesTable).where(eq(sql`lower(${invitesTable.email})`, email.toLowerCase()));
}

/** Lascia corsi e istituti in ordine, o si ferma se resterebbero senza nessuno. */
async function detachTeacher(tx: Tx, teacherId: number, email: string): Promise<void> {
  // Due colleghi che se ne vanno insieme passano uno alla volta: il secondo conta
  // chi e' rimasto davvero. Sempre in ordine di id, cosi' non si aspettano a vicenda.
  await tx.execute(sql`SELECT id FROM institutions WHERE id IN (
      SELECT institution_id FROM institution_members WHERE teacher_id = ${teacherId}
      UNION SELECT c.institution_id FROM classes c JOIN class_teachers ct ON ct.class_id = c.id WHERE ct.teacher_id = ${teacherId})
    ORDER BY id FOR UPDATE`);
  const mine = await tx
    .select({ classId: classTeachersTable.classId, role: classTeachersTable.role, name: classesTable.name })
    .from(classTeachersTable)
    .innerJoin(classesTable, eq(classesTable.id, classTeachersTable.classId))
    .where(eq(classTeachersTable.teacherId, teacherId))
    .for("update");
  for (const c of mine) {
    const colleagues = (
      await tx
        .select({ id: classTeachersTable.id, teacherId: classTeachersTable.teacherId, role: classTeachersTable.role, name: teachersTable.name })
        .from(classTeachersTable)
        .innerJoin(teachersTable, eq(teachersTable.id, classTeachersTable.teacherId))
        .where(eq(classTeachersTable.classId, c.classId))
        .orderBy(classTeachersTable.id)
    ).filter((t) => t.teacherId !== teacherId && t.role !== TUTOR_ROLE);
    if (!colleagues.length) {
      const [{ count }] = (await tx.execute(sql`SELECT count(*)::int AS count FROM students WHERE class_id = ${c.classId}`)).rows as Array<{ count: number }>;
      if (count > 0) {
        throw new ErasureBlocked(
          `Sei l'unico docente di "${c.name}", che ha ancora studenti iscritti. Aggiungi prima un collega al corso: studenti e voti restano dove sono.`,
        );
      }
      await tx.delete(classesTable).where(eq(classesTable.id, c.classId));
      continue;
    }
    const heir = colleagues.find((t) => t.role === "coordinatore") ?? colleagues[0];
    if (heir.role !== "coordinatore" && c.role === "coordinatore") {
      await tx.update(classTeachersTable).set({ role: "coordinatore" }).where(eq(classTeachersTable.id, heir.id));
    }
    await tx
      .update(classesTable)
      .set({ teacherId: heir.teacherId, teacherName: heir.name })
      .where(and(eq(classesTable.id, c.classId), eq(classesTable.teacherId, teacherId)));
  }

  const memberships = await tx
    .select({ institutionId: institutionMembersTable.institutionId, role: institutionMembersTable.role, name: institutionsTable.name })
    .from(institutionMembersTable)
    .innerJoin(institutionsTable, eq(institutionsTable.id, institutionMembersTable.institutionId))
    .where(eq(institutionMembersTable.teacherId, teacherId));
  for (const m of memberships.filter((x) => x.role === "amministratore")) {
    const [left] = (await tx.execute(sql`
      SELECT count(*) FILTER (WHERE role = 'amministratore')::int AS admins, count(*)::int AS members,
        (SELECT count(*)::int FROM classes WHERE institution_id = ${m.institutionId}) AS classes
      FROM institution_members WHERE institution_id = ${m.institutionId} AND teacher_id <> ${teacherId}`)).rows as Array<{
      admins: number;
      members: number;
      classes: number;
    }>;
    if (left.admins > 0) continue;
    if (left.members > 0 || left.classes > 0) {
      throw new ErasureBlocked(`Sei l'unico amministratore di "${m.name}". Nomina prima un altro amministratore.`);
    }
    await tx.delete(institutionsTable).where(eq(institutionsTable.id, m.institutionId));
  }

  // I materiali in uso restano al corso, senza il nome; quelli mai condivisi se ne vanno.
  await tx.execute(sql`DELETE FROM materials m WHERE m.teacher_id = ${teacherId}
    AND NOT EXISTS (SELECT 1 FROM material_classes x WHERE x.material_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM oral_sessions x WHERE x.material_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM quiz_attempts x WHERE x.material_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM written_exams x WHERE x.material_id = m.id)`);
  await tx.execute(sql`UPDATE class_posts SET author_name = 'Docente' WHERE teacher_id = ${teacherId}`);
  await deleteInvitesTo(tx, email);
  await tx.delete(teachersTable).where(eq(teachersTable.id, teacherId));
}

/** Prova tutta la cancellazione, accesso compreso, senza eseguirla: i blocchi si scoprono prima di toccare i file. */
class DryRun extends Error {}

/** Cancella l'account di chi chiama e i suoi dati, in tutti i corsi. */
export async function deleteAccount(user: { authUserId: string; accessToken: string; email: string }): Promise<void> {
  const { authUserId } = user;
  const [teacher] = await db.select().from(teachersTable).where(eq(teachersTable.authUserId, authUserId));

  // I file dei materiali che restano al corso.
  let kept: string[] = [];
  const eraseRows = async (tx: Tx) => {
    const enrolments = await tx.select().from(studentsTable).where(eq(studentsTable.authUserId, authUserId));
    // Le altre iscrizioni della stessa persona non sono omonimi.
    for (const e of enrolments) await deleteReviewsAndNamed(tx, e, sql`s.name = ${e.name} AND s.auth_user_id IS DISTINCT FROM ${authUserId}`);
    for (const table of [
      "quiz_attempts",
      "oral_sessions",
      "photo_corrections",
      "written_exam_submissions",
      "diagnosis_items",
      "class_post_reads",
      "class_join_requests",
      "module_lesson_progress",
    ]) {
      await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE auth_user_id = ${authUserId}`);
    }
    await tx.delete(deviceTokensTable).where(eq(deviceTokensTable.authUserId, authUserId));
    if (teacher) {
      // Le risposte di un docente servono ancora alla classe: resta il testo, non chi l'ha scritto.
      await tx.execute(sql`UPDATE class_post_comments SET author_name = 'Docente', auth_user_id = 'eliminato'
        WHERE auth_user_id = ${authUserId} AND author_role = 'docente'`);
    }
    await tx.execute(sql`DELETE FROM class_post_comments WHERE auth_user_id = ${authUserId}`);
    await tx.delete(studentsTable).where(eq(studentsTable.authUserId, authUserId));
    // La spesa del mese deve tornare, ma non serve sapere di chi era.
    await tx.execute(sql`UPDATE ai_usage SET auth_user_id = 'eliminato-' || gen_random_uuid() WHERE auth_user_id = ${authUserId}`);
    await tx.update(invitesTable).set({ acceptedByAuthUserId: null }).where(eq(invitesTable.acceptedByAuthUserId, authUserId));
    await deleteInvitesTo(tx, user.email);
    if (teacher) await detachTeacher(tx, teacher.id, teacher.email);
    kept = await names(tx, sql`SELECT ${FILE_KEY(sql`file_url`)} AS name FROM materials WHERE starts_with(file_url, ${`/objects/uploads/${authUserId}/`})`);
    // L'accesso vero e proprio: sta nello stesso database, gestito da Supabase.
    if (await exists(tx, "auth.users")) await tx.execute(sql`DELETE FROM auth.users WHERE id::text = ${authUserId}`);
  };

  const files = [
    ...(await uploadsOf(authUserId)),
    ...(await names(
      db,
      sql`SELECT ${FILE_KEY(sql`image_object_path`)} AS name FROM photo_corrections WHERE auth_user_id = ${authUserId}
          UNION SELECT ${FILE_KEY(sql`audio_object_path`)} FROM written_exam_submissions WHERE auth_user_id = ${authUserId} AND audio_object_path IS NOT NULL
          UNION SELECT ${FILE_KEY(sql`file_url`)} FROM materials WHERE starts_with(file_url, ${`/objects/uploads/${authUserId}/`})`,
    )),
  ];
  await db
    .transaction(async (tx) => {
      await eraseRows(tx);
      throw new DryRun();
    })
    .catch((err) => {
      if (!(err instanceof DryRun)) throw err;
    });
  await deleteFiles(files.filter((f) => !kept.includes(f)), user);

  await db.transaction(eraseRows);
}
