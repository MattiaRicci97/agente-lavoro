import { Router, type IRouter, type Response } from "express";
import { eq } from "drizzle-orm";
import { db, studentsTable } from "@sillabo/db";
import { requireAuth, requireTeacher, forgetCachedUser } from "../middlewares/auth";
import { isClassTeacher, isCoordinator } from "../lib/classAccess";
import { deleteAccount, ErasureBlocked, removeStudentFromClass } from "../lib/erasure";
import { passwordMatches } from "../lib/supabase";

const router: IRouter = Router();

const failed = (res: Response) =>
  res.status(502).json({ error: "La cancellazione non e' andata a buon fine. Riprova tra poco." });

/** Il coordinatore toglie uno studente dal corso, con i dati di quel corso. */
router.delete("/students/:id", requireTeacher, async (req, res): Promise<void> => {
  const studentId = Number(req.params.id);
  const [student] = Number.isInteger(studentId)
    ? await db.select().from(studentsTable).where(eq(studentsTable.id, studentId))
    : [];
  if (!student || !(await isClassTeacher(req.teacher!.id, student.classId))) {
    res.status(404).json({ error: "Studente non trovato" });
    return;
  }
  if (!(await isCoordinator(req.teacher!.id, student.classId))) {
    res.status(403).json({ error: "Solo il coordinatore del corso può togliere uno studente" });
    return;
  }
  try {
    await removeStudentFromClass(student.id, { authUserId: req.authUserId!, accessToken: req.accessToken! });
  } catch (err) {
    req.log.error({ err, studentId }, "Studente non tolto dal corso");
    failed(res);
    return;
  }
  res.status(204).end();
});

/**
 * Chi usa Sillabo cancella il proprio account. Si richiede la password: su un
 * computer condiviso una sessione aperta non deve bastare.
 */
router.post("/me/delete", requireAuth, async (req, res): Promise<void> => {
  const password = (req.body as { password?: unknown } | undefined)?.password;
  if (typeof password !== "string" || !password) {
    res.status(400).json({ error: "Scrivi la tua password per confermare" });
    return;
  }
  try {
    if (!(await passwordMatches(req.authUser!.email, password))) {
      res.status(403).json({ error: "Password non corretta" });
      return;
    }
    await deleteAccount({ authUserId: req.authUserId!, accessToken: req.accessToken!, email: req.authUser!.email });
  } catch (err) {
    if (err instanceof ErasureBlocked) {
      res.status(409).json({ error: err.message });
      return;
    }
    req.log.error({ err }, "Account non cancellato");
    failed(res);
    return;
  }
  forgetCachedUser(req.authUserId!);
  res.status(204).end();
});

export default router;
